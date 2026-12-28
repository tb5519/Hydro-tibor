import { escapeRegExp } from 'lodash';
import type { Filter } from 'mongodb';
import { ValidationError } from '../error';
import type { DomainDoc, ProblemDoc, Tdoc } from '../interface';
import { PERM } from '../model/builtin';
import domain from '../model/domain';
import problem from '../model/problem';
import user from '../model/user';
import workspace from '../model/workspace';
import type { Handler } from '../service/server';
import { getOjDomainQuery, isScratchDomain } from './domain_type';
import { isPlatformOwnerAccount } from './platform_owner';
import { canOpenNativeDomainTools, canUseDomainSettings } from './teacher_domains';

interface Choice { domainId: string; docId: number }

const identity = (choice: Choice) => JSON.stringify([choice.domainId, choice.docId]);
const choiceError = () => new ValidationError('problemSources', null, '有题目已删除或你没有权限使用，请重新选择。');
const selectionFields = ['domainId', 'docId', 'pid', 'title', 'owner', 'maintainer', 'hidden', 'reference', 'homeworkReference'] as const;

function bankOwnership(handler: Handler) {
    const uid = handler.user._id;
    const filters: Filter<DomainDoc>[] = [{ owner: uid }, { createdBy: uid }];
    // Hydro registers the built-in bank under the system user at installation.
    if (isPlatformOwnerAccount(handler.user)) filters.push({ _id: 'system' });
    return filters;
}

async function homeworkBanks(handler: Handler) {
    const current = handler.domain;
    if (!canUseDomainSettings(handler)) return [current];
    const owned = await domain.getMulti({
        $and: [workspace.getDomainQuery(workspace.resolveDomainWorkspaceId(current)), getOjDomainQuery(), {
            _id: { $ne: current._id }, $or: bankOwnership(handler),
        }],
    }).sort({ name: 1, _id: 1 }).toArray();
    const editable = await Promise.all(owned.map(async (bank) => await canOpenNativeDomainTools(handler, bank) ? bank : null));
    return [current, ...editable.filter(Boolean)];
}

export async function homeworkDestinations(handler: Handler) {
    if (!handler.user.hasPerm(PERM.PERM_CREATE_HOMEWORK) && !canUseDomainSettings(handler)) return [];
    const current = handler.domain;
    const ownsSource = current.owner === handler.user._id || current.createdBy === handler.user._id
        || (current._id === 'system' && isPlatformOwnerAccount(handler.user));
    const banks = ownsSource && !isScratchDomain(current)
        ? await homeworkBanks(handler) : [handler.domain];
    const destinations = await Promise.all(banks.map(async (bank) => {
        const teacher = bank._id === handler.domain._id ? handler.user : await user.getById(bank._id, handler.user._id, handler.user.scope);
        return teacher?.hasPerm(PERM.PERM_CREATE_HOMEWORK)
            ? { id: bank._id, name: bank.name || bank._id, url: handler.url('homework_create', { domainId: bank._id }) } : null;
    }));
    return destinations.filter(Boolean);
}

export async function homeworkSourceDomains(handler: Handler) {
    return (await homeworkBanks(handler)).map((bank) => ({ id: bank._id, name: bank.name || bank._id }));
}

function publicChoice(pdoc: Pick<ProblemDoc, 'domainId' | 'docId' | 'pid' | 'title'>) {
    return { domainId: pdoc.domainId, docId: pdoc.docId, pid: pdoc.pid || '', title: pdoc.title };
}

export async function searchHomeworkProblems(handler: Handler, sourceDomain: string, query: string) {
    const banks = await homeworkBanks(handler);
    if (!banks.some((bank) => bank._id === sourceDomain)) throw choiceError();
    const uid = handler.user._id;
    const teacher = sourceDomain === handler.domain._id ? handler.user : await user.getById(sourceDomain, uid, handler.user.scope);
    if (!teacher?.hasPerm(PERM.PERM_VIEW_PROBLEM)) return [];
    const filters: Filter<ProblemDoc>[] = [{ homeworkReference: { $ne: true } }];
    if (!teacher.hasPerm(PERM.PERM_VIEW_PROBLEM_HIDDEN)) filters.push({ $or: [{ hidden: { $ne: true } }, { owner: uid }, { maintainer: uid }] });
    if (sourceDomain !== handler.domain._id) filters.push({
        $or: [{ reference: { $exists: false } }, { 'reference.domainId': { $in: banks.map((bank) => bank._id) } }],
    });
    const term = query.trim().slice(0, 100);
    if (term) {
        const text = new RegExp(escapeRegExp(term), 'i');
        filters.push({ $or: [{ title: text }, { pid: text }, ...(/^\d+$/.test(term) ? [{ docId: +term }] : [])] });
    }
    const found = await problem.getMulti(sourceDomain, filters.length ? { $and: filters } : {}, [...selectionFields])
        .sort({ docId: -1 }).limit(24).toArray();
    return found.map(publicChoice);
}

function parseChoices(value: string) {
    let parsed: unknown;
    try { parsed = JSON.parse(value); } catch { throw choiceError(); }
    if (!Array.isArray(parsed) || !parsed.length) throw choiceError();
    const unique = new Map<string, Choice>();
    for (const item of parsed) {
        if (!item || typeof item.domainId !== 'string' || !item.domainId || !Number.isSafeInteger(item.docId) || item.docId <= 0) throw choiceError();
        const choice = { domainId: item.domainId, docId: item.docId };
        unique.set(identity(choice), choice);
    }
    return [...unique.values()];
}

async function loadChoices(handler: Handler, choices: Choice[]) {
    if (!choices.length) return [];
    const allowed = new Map((await homeworkBanks(handler)).map((bank) => [bank._id, bank]));
    const grouped = new Map<string, number[]>();
    for (const choice of choices) {
        if (!allowed.has(choice.domainId)) throw choiceError();
        if (!grouped.has(choice.domainId)) grouped.set(choice.domainId, []);
        grouped.get(choice.domainId).push(choice.docId);
    }
    const loaded = new Map(await Promise.all([...grouped].map(async ([id, pids]) => {
        const teacher = id === handler.domain._id ? handler.user : await user.getById(id, handler.user._id, handler.user.scope);
        const docs = await problem.getList(id, pids, true, false, [...selectionFields], true);
        return [id, { teacher, docs }] as const;
    })));
    return choices.map(({ domainId, docId }) => {
        const { teacher, docs } = loaded.get(domainId);
        const doc = docs[docId];
        if (!doc || doc.homeworkReference || !teacher || !problem.canViewBy(doc, teacher)) throw choiceError();
        return doc;
    });
}

export async function preloadHomeworkProblems(handler: Handler, sourceDomain: string, ids: string) {
    if (!ids) return [];
    const choices = parseChoices(JSON.stringify(ids.split(',').map((id) => ({ domainId: sourceDomain, docId: Number(id) }))));
    return (await loadChoices(handler, choices)).map(publicChoice);
}

async function localAssignmentProblems(domainId: string, pids: number[]) {
    return problem.getList(domainId, pids, true, false, [...selectionFields], true);
}

export async function presentHomeworkProblems(domainId: string, tdoc: Tdoc) {
    const local = await localAssignmentProblems(domainId, tdoc.pids);
    return Promise.all(tdoc.pids.filter((pid) => local[pid]).map(async (pid) => {
        const item = local[pid];
        if (!item.homeworkReference || !item.reference) return publicChoice(item);
        const original = await problem.get(item.reference.domainId, item.reference.pid, ['pid', 'title']);
        return publicChoice({ domainId: item.reference.domainId, docId: item.reference.pid, pid: original?.pid, title: original?.title || item.title });
    }));
}

export async function resolveHomeworkProblems(handler: Handler, previous: Tdoc | null, value?: string, legacy = '') {
    const target = handler.domain._id;
    const previousIds = previous?.pids || [];
    const existing = await localAssignmentProblems(target, previousIds);
    if (value === undefined) {
        const pids = [...new Set(legacy.replace(/，/g, ',').split(',').map(Number).filter(Boolean))];
        const docs = await problem.getList(target, pids, handler.user.hasPerm(PERM.PERM_VIEW_PROBLEM_HIDDEN) || handler.user._id,
            true, [...selectionFields], true);
        if (pids.some((pid) => docs[pid]?.homeworkReference && !previousIds.includes(pid))) throw choiceError();
        return pids;
    }
    const retained = new Map(Object.values(existing).filter((doc) => doc.homeworkReference && doc.reference).map((doc) => [
        identity({ domainId: doc.reference.domainId, docId: doc.reference.pid }), doc.docId,
    ]));
    const choices = parseChoices(value);
    const additions = choices.filter((choice) => !retained.has(identity(choice)));
    const loaded = await loadChoices(handler, additions);
    const roots = await loadChoices(handler, loaded.filter((doc) => doc.domainId !== target && doc.reference)
        .map((doc) => ({ domainId: doc.reference.domainId, docId: doc.reference.pid })));
    if (roots.some((doc) => doc.reference)) throw choiceError();
    const canonical = new Map(roots.map((doc) => [identity(doc), doc]));
    const sources = loaded.map((doc) => doc.domainId !== target && doc.reference
        ? canonical.get(identity({ domainId: doc.reference.domainId, docId: doc.reference.pid })) : doc);
    const exact = await Promise.all(sources.map(async (doc) => doc.domainId === target ? doc : await problem.get(
        doc.domainId, doc.docId, [...problem.PROJECTION_PUBLIC, 'objectivePaper'], true,
    )));
    if (exact.some((doc, index) => !doc || (sources[index].domainId !== target && (doc.reference || doc.homeworkReference || problem.isObjectiveSource(doc))))) throw choiceError();
    const ids = new Map(retained);
    for (const [index, doc] of exact.entries()) {
        // Allocate numeric ids sequentially within this request; the unique index also covers concurrent requests.
        // eslint-disable-next-line no-await-in-loop
        ids.set(identity(additions[index]), doc.domainId === target ? doc.docId : await problem.ensureHomeworkReference(target, doc));
    }
    return [...new Set(choices.map((choice) => ids.get(identity(choice))))];
}
