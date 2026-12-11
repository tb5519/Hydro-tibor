import type { Handler } from '../service/server';
import problem from '../model/problem';
import user from '../model/user';
import type { mergeLearningTime } from './learning_time';
import { trainingDurationEstimate } from './training_dashboard';

type LearningTime = ReturnType<typeof mergeLearningTime>;
export interface ProblemRecord {
    _id: { domainId: string, pid: number };
    submits: number;
    accepted: number | boolean;
}
export interface DailyPracticeSummary {
    quizDay: string;
    domainIds: string[];
    total: number;
    answered: number;
    correctCount: number;
    hasAnswersInRange: boolean;
}

const emptyTime = () => ({ seconds: 0, autonomousSeconds: 0, classSeconds: 0, hasEstimate: false });
type RowTime = ReturnType<typeof emptyTime>;
type Question = RowTime & { kind: 'problem'; domainId: string; docId: number; submits: number; accepted: boolean };
type Practice = RowTime & { kind: 'daily'; quizDay: string; domains: Set<string>; timedQuestions: Set<string>; submits: number };

function applySourceTime(item: RowTime, source: LearningTime['sources'][number]) {
    item.seconds += source.seconds;
    item.autonomousSeconds += source.estimatedSeconds;
    item.classSeconds += source.classTrainingEstimatedSeconds;
    item.hasEstimate ||= source.hasEstimate || source.classTrainingUpperSeconds - source.classTrainingSeconds > 0.001;
}

const total = (item: RowTime) => item.autonomousSeconds + item.classSeconds;

export async function loadTrainingProblemDetails(
    handler: Handler, times: LearningTime, records: ProblemRecord[], domains: { id: string, name: string }[],
    quizSessions: DailyPracticeSummary[],
) {
    const names = new Map(domains.map(({ id, name }) => [id, name]));
    const quizSummary = new Map(quizSessions.map((session) => [session.quizDay, session]));
    const questions = new Map<string, Question>();
    const practices = new Map<string, Practice>();
    function question(domainId: string, docId: number) {
        const key = JSON.stringify([domainId, docId]);
        let row = questions.get(key);
        if (!row) {
            row = { kind: 'problem', domainId, docId, ...emptyTime(), submits: 0, accepted: false };
            questions.set(key, row);
        }
        return row;
    }
    function practice(quizDay: string) {
        let row = practices.get(quizDay);
        if (!row) {
            const summary = quizSummary.get(quizDay);
            row = { kind: 'daily', quizDay, ...emptyTime(), domains: new Set(summary?.domainIds),
                timedQuestions: new Set(), submits: summary?.answered ?? 0 };
            practices.set(quizDay, row);
        }
        return row;
    }
    let otherPracticeSeconds = 0;
    let otherEstimated = false;
    for (const classroom of times.domains) {
        const unassigned = classroom.unattributedEstimatedSeconds + classroom.unattributedClassTrainingEstimatedSeconds;
        otherPracticeSeconds += unassigned;
        otherEstimated ||= unassigned > 0;
    }
    for (const source of times.sources) {
        const bank = source.problemDomainId || source.domainId;
        const seconds = source.estimatedSeconds + source.classTrainingEstimatedSeconds;
        if (!names.has(bank) || !['problem', 'daily'].includes(source.kind) || !(source.pid > 0)) {
            otherPracticeSeconds += seconds;
            otherEstimated ||= source.hasEstimate;
            continue;
        }
        if (source.kind === 'daily' && source.quizDay) {
            const item = practice(source.quizDay);
            item.domains.add(bank);
            item.timedQuestions.add(JSON.stringify([bank, source.pid]));
            applySourceTime(item, source);
        } else applySourceTime(question(bank, source.pid), source);
    }
    for (const session of quizSessions) if (session.hasAnswersInRange) practice(session.quizDay);
    for (const record of records) {
        if (!names.has(record._id.domainId)) continue;
        const item = question(record._id.domainId, record._id.pid);
        item.submits += record.submits;
        item.accepted ||= !!record.accepted;
    }

    const ordered = [...questions.values(), ...practices.values()].sort((a, b) => {
        const rank = total(b) - total(a) || b.submits - a.submits;
        if (rank) return rank;
        if (a.kind === 'daily' && b.kind === 'daily') return b.quizDay.localeCompare(a.quizDay);
        if (a.kind === 'problem' && b.kind === 'problem') return a.domainId.localeCompare(b.domainId) || a.docId - b.docId;
        return a.kind === 'daily' ? -1 : 1;
    });
    const visible = ordered.slice(0, 50);
    const byBank = new Map<string, number[]>();
    for (const item of visible) {
        if (item.kind === 'daily') continue;
        if (!byBank.has(item.domainId)) byBank.set(item.domainId, []);
        byBank.get(item.domainId).push(item.docId);
    }
    const banks = new Map(await Promise.all([...byBank].map(async ([id, pids]) => {
        const [viewer, docs] = await Promise.all([
            user.getById(id, handler.user._id),
            problem.getList(id, pids, true, false, ['docId', 'pid', 'title', 'hidden', 'owner', 'maintainer', 'objectiveKind'], true, true),
        ]);
        return [id, { viewer, docs }] as const;
    })));
    const problems = visible.map((row) => {
        const estimatedSeconds = total(row);
        const time = { seconds: row.seconds, estimatedSeconds, hasEstimate: row.hasEstimate,
            autonomousSeconds: row.autonomousSeconds, classTrainingSeconds: row.classSeconds,
            timeLabel: trainingDurationEstimate(estimatedSeconds, row.hasEstimate),
            autonomousLabel: trainingDurationEstimate(row.autonomousSeconds, row.hasEstimate),
            classTrainingLabel: row.classSeconds ? trainingDurationEstimate(row.classSeconds, row.hasEstimate) : '',
            submits: row.submits };
        if (row.kind === 'daily') {
            const summary = quizSummary.get(row.quizDay);
            const questionCount = summary?.total || row.timedQuestions.size;
            return {
                kind: row.kind, quizDay: row.quizDay, questionCount, correctCount: summary?.correctCount ?? 0,
                title: `（${row.quizDay}）每日一练（${questionCount} 题）`,
                domainName: domains.filter(({ id }) => row.domains.has(id)).map(({ name }) => name).join(' · '),
                ...time,
            };
        }
        const { docs, viewer } = banks.get(row.domainId);
        const found = docs[row.docId];
        const canView = found && viewer && problem.canViewBy(found, viewer);
        return {
            kind: row.kind, domainId: row.domainId, domainName: names.get(row.domainId),
            pid: canView ? (found.pid || row.docId) : null,
            title: canView ? found.title : (found ? '暂不可查看的题目' : '题目已移除'),
            url: canView ? handler.url('problem_detail', { domainId: row.domainId, pid: found.pid || row.docId }) : '',
            ...time, accepted: row.accepted,
        };
    });
    return { problems, problemLimit: ordered.length > visible.length ? visible.length : null, otherPracticeSeconds,
        otherPracticeLabel: otherPracticeSeconds ? trainingDurationEstimate(otherPracticeSeconds, otherEstimated) : '' };
}
