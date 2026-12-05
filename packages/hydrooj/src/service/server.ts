import { resolve } from 'path';
import cac from 'cac';
import fs from 'fs-extra';
import cache from 'koa-static-cache';
import { type FindCursor, ObjectId } from 'mongodb';
import {
    applyApiHandler, ConnectionHandler as ConnectionHandlerOriginal,
    Handler as HandlerOriginal, HydroError, NotFoundError, UserFacingError,
    WebService,
} from '@hydrooj/framework';
import { errorMessage, Time } from '@hydrooj/utils';
import { Context } from '../context';
import { PermissionError, PrivilegeError } from '../error';
import type { DomainDoc } from '../interface';
import type { ContestEntryContext } from '../lib/contest_entry';
import { isHomePosterImageRequest } from '../lib/decorative_image_access';
import { isDomainAvatarImageRequest } from '../lib/domain_avatar_access';
import { isOjDomainPath, isScratchDomain, scratchObjectiveRoute } from '../lib/domain_type';
import { teacherManagedDomains } from '../lib/teacher_domains';
import { getRootDomainRedirect } from '../lib/login_domain';
import { publicMediaCache } from '../lib/public_media_cache';
import { isScratchShareRequest } from '../lib/scratch_share_access';
import { Logger } from '../logger';
import { PERM, PRIV } from '../model/builtin';
import * as opcount from '../model/opcount';
import * as OplogModel from '../model/oplog';
import system from '../model/system';
import token from '../model/token';
import db from './db';
import baseLayer from './layers/base';
import domainLayer from './layers/domain';
import userLayer from './layers/user';
import { resolveWorkspaceAccess } from './layers/workspace';

const argv = cac().parse();
const ignoredLimit = `,${argv.options.ignoredLimit},`;

const logger = new Logger('server');

// A create/http event's return value cannot stop framework handler execution.
// This private control signal exits that dispatcher before the wrong domain's
// handler runs; onerror converts it into the ordinary redirect response.
class RootDomainRedirect extends NotFoundError { }

// Domains are private learning spaces. Keep sign-in flows and the tiny public
// UI bootstrap surface available to guests; every other domain route is
// redirected to its own login page by the common error handler below.
const GUEST_ACCESSIBLE_PATHS = [
    /^\/login$/,
    /^\/register(?:\/[^/]+)?$/,
    /^\/lostpass(?:\/[^/]+)?$/,
    /^\/oauth\/[^/]+\/(?:login|callback)$/,
    /^\/user\/(?:tfa|webauthn)$/,
    /^\/language\/[^/]+$/,
    /^\/(?:lazy|resource)\/[^/]+\/[^/]+$/,
    /^\/service-worker-config$/,
];

export function isClassTimeIngestionRequest(path: string, method: string) {
    return path === '/training-time/classes' && method.toUpperCase() === 'POST';
}

function isGuestAccessiblePath(path: string, method: string) {
    return isDomainAvatarImageRequest(path, method) || isHomePosterImageRequest(path, method) || isScratchShareRequest(path, method)
        || (path === '/classflow/authorize' && method.toUpperCase() === 'GET')
        || (['/classflow/roster', '/classflow/token', '/classflow/classes'].includes(path) && method.toUpperCase() === 'POST')
        || isClassTimeIngestionRequest(path, method)
        || GUEST_ACCESSIBLE_PATHS.some((pattern) => pattern.test(path));
}

declare module '@hydrooj/framework' {
    export interface HandlerCommon {
        domain: DomainDoc;
        contestEntryContext?: ContestEntryContext;

        paginate<T>(cursor: FindCursor<T>, page: number, key: string): Promise<[docs: T[], numPages: number, count: number]>;
        paginate<T>(cursor: FindCursor<T>, page: number, limit: number): Promise<[docs: T[], numPages: number, count: number]>;
        progress(message: string, params: any[]): void;
        limitRate(op: string, periodSecs: number, maxOperations: number, defaultKey?: string): Promise<void>;
        renderTitle(str: string): string;
    }
}

export { Mutation, Query } from '@hydrooj/framework/api';
export * from '@hydrooj/framework/decorators';
export * from '@hydrooj/framework/validator';

/*
 * For security concern, some API requires sudo privilege to access.
 * And for some superadmin operations,
 * we do not allow them using a password to perform the sudo operation,
 * as most user choose to use "remember password" option.
 * When teachers are using a superuser account, accessing from classrooms,
 * it may lead to serious security issues.
 * !!! Please make sure that all superuser accounts have two factor authentication enabled. !!!
 */
export function requireSudo(target: any, funcName: string, obj: any) {
    const originalMethod = obj.value;
    obj.value = function sudo(this: Handler, ...args: any[]) {
        if (this.session.sudo && Date.now() - this.session.sudo < Time.hour) {
            if (this.session.sudoArgs?.referer) this.request.headers.referer = this.session.sudoArgs.referer;
            this.session.sudoArgs = null;
            return originalMethod.call(this, ...args);
        }
        this.session.sudoArgs = {
            method: this.request.method,
            referer: this.request.headers.referer,
            args: this.args,
            redirect: this.request.originalPath,
        };
        this.response.redirect = this.url('user_sudo');
        return 'cleanup';
    };
    return obj;
}

export class Handler extends HandlerOriginal {
    domain: DomainDoc;
}
export class ConnectionHandler extends ConnectionHandlerOriginal {
    domain: DomainDoc;
}

export async function apply(ctx: Context) {
    ctx.plugin(WebService, {
        keys: system.get('session.keys'),
        proxy: !!system.get('server.xproxy') || !!system.get('server.xff'),
        cors: system.get('server.cors') || '',
        upload: system.get('server.upload') || '256m',
        port: argv.options.port || system.get('server.port'),
        host: argv.options.host || system.get('server.host'),
        xff: system.get('server.xff'),
        xhost: system.get('server.xhost'),
    });
    if (process.env.HYDRO_CLI) return;
    await ctx.inject(['server', 'oauth', 'setting'], (childContext) => {
        const { server, on, oauth } = childContext;
        server.addHandlerLayer('init', async (c, next) => {
            const init = Date.now();
            try {
                await next();
            } finally {
                const finish = Date.now();
                if (finish - init > 5000) {
                    // JSON credentials must never enter the persistent slow-request log.
                    if (isClassTimeIngestionRequest(c.request.path, c.request.method) && c.handler?.args) delete c.handler.args.token;
                    if (c.request.path === '/classflow/token' && c.handler?.args) {
                        delete c.handler.args.code;
                        delete c.handler.args.code_verifier;
                    }
                    const method = c.request.method;
                    const id = await OplogModel.log(c.handler, 'slow_request', { method, processtime: finish - init });
                    logger.warn(`Slow handler: ID=${id}, `, method, c.path, `${finish - init}ms`);
                }
                // TODO metrics: calc avg response time
            }
        });

        applyApiHandler(childContext, 'api', '/api/:op');
        server.setDefaultContext(childContext);

        // This stable URL controls all subsequent browser requests. It must not
        // inherit the public asset cache lifetime, including compressed variants
        // or a version-query registration served through an intermediary cache.
        server.addServerLayer('service-worker-cache', async (c, next) => {
            const worker = c.request.path === '/service-worker.js'
                && ['GET', 'HEAD'].includes(c.request.method.toUpperCase());
            await next();
            if (!worker) return;
            c.set('Cache-Control', 'no-store, no-cache, max-age=0, must-revalidate');
            c.set('CDN-Cache-Control', 'no-store');
            c.set('Surrogate-Control', 'no-store');
            c.remove('Expires');
        });

        // The sandboxed editor has an opaque origin and reads only public
        // editor assets here. Private domain APIs retain their own policy.
        server.addServerLayer('scratch-editor-cors', async (c, next) => {
            const editorAsset = /^\/scratch-editor\//.test(c.request.path)
                && ['GET', 'HEAD'].includes(c.request.method.toUpperCase());
            await next();
            if (editorAsset && c.status >= 200 && c.status < 400) {
                c.set('Access-Control-Allow-Origin', '*');
                if (/^\/scratch-editor\/(?:editor\.html|build-manifest\.json)$/.test(c.request.path)) {
                    c.set('Cache-Control', 'no-cache');
                } else if (/^\/scratch-editor\/js\/(?:[^/]+\/)*[^/]+\.[a-f0-9]{16,64}\.js$/.test(c.request.path)) {
                    c.set('Cache-Control', 'public, max-age=31536000, immutable');
                }
            }
        });

        for (const addon of [...Object.values(global.addons)].reverse()) {
            const dir = resolve(addon, 'public');
            if (!fs.existsSync(dir)) continue;
            // Deployed containers also run the debug launcher with prepared UI assets.
            if (!argv.options.public) {
                server.addServerLayer(`${addon}_public_media`, publicMediaCache(dir));
            }
            server.addServerLayer(`${addon}_public`, cache(dir, {
                // koa-static-cache expects seconds; versioned media above uses its own one-year policy.
                maxAge: argv.options.public ? 0 : 24 * 3600,
                // Local rebuilds create new hashed chunks after this cache is initialized.
                dynamic: process.env.NODE_ENV === 'development',
            }));
        }

        server.addServerLayer('domain', domainLayer);
        server.addWSLayer('domain', domainLayer);
        server.addLayer('base', baseLayer);
        server.addLayer('user', userLayer);

        const cachedTranslate = ctx.i18n.translate;

        server.handlerMixin({
            url(name: string, ...kwargsList: Record<string, any>[]) {
                if (name === '#') return '#';
                let res = '#';
                const args: any = Object.create(null);
                const query: any = Object.create(null);
                for (const kwargs of kwargsList) {
                    for (const key in kwargs) {
                        if (kwargs[key] instanceof ObjectId) args[key] = kwargs[key].toHexString();
                        else if (key !== 'query') args[key] = kwargs[key].toString().replace(/\//g, '%2F');
                    }
                    for (const key in kwargs.query || {}) {
                        if (query[key] instanceof ObjectId) query[key] = kwargs.query[key].toHexString();
                        else query[key] = kwargs.query[key].toString();
                    }
                }
                if (this.contestEntryContext) {
                    const { applyContestEntryUrl } = require('../lib/contest_entry');
                    applyContestEntryUrl(this.contestEntryContext, name, args, query);
                }
                try {
                    const { anchor } = args;
                    let withDomainId = args.domainId || false;
                    const domainId = this.contestEntryContext?.domain._id || this.args.domainId;
                    const host = (this.contestEntryContext?.domain || this.domain)?.host;
                    if (domainId !== 'system' && (
                        !this.request.host
                        || (host instanceof Array
                            ? (!host.includes(this.request.host))
                            : this.request.host !== host)
                    )) withDomainId ||= domainId;
                    delete args.query;
                    res = server.router.url(name, args, { query }).toString();
                    if (anchor) res = `${res}#${anchor}`;
                    if (withDomainId) res = `/d/${withDomainId}${res}`;
                } catch (e) {
                    logger.warn(e.message);
                    logger.info('%s %o', name, args);
                    if (!e.message.includes('Expected') || !e.message.includes('to match')) logger.info('%s', e.stack);
                }
                return res;
            },
            translate(str: string) {
                if (!str) return '';
                const lang = this.user?.viewLang || this.session?.viewLang;
                const langs = lang
                    ? [lang, ...this.context.acceptsLanguages()]
                    : [...this.context.acceptsLanguages(), system.get('server.language')];
                return cachedTranslate(str.toString(), langs);
            },
            paginate<T>(cursor: FindCursor<T>, page: number, key: string | number) {
                return db.paginate(cursor, page, typeof key === 'number' ? key : (this.ctx.setting.get(`pagination.${key}`) || 20));
            },
            checkPerm(...args: bigint[]) {
                if (!this.user.hasPerm(...args)) {
                    if (this.user.hasPriv(PRIV.PRIV_USER_PROFILE)) throw new PermissionError(...args);
                    throw new PrivilegeError(PRIV.PRIV_USER_PROFILE);
                }
            },
            checkPriv(...args: number[]) {
                if (!this.user.hasPriv(...args)) throw new PrivilegeError(...args);
            },
            progress(message: string, params: any[] = []) {
                Hydro.model.message.sendInfo(this.user._id, JSON.stringify({ message, params }));
            },
            async limitRate(
                op: string, periodSecs: number, maxOperations: number, defaultKey = system.get('limit.by_user') ? '{{ip}}@{{user}}' : '{{ip}}',
            ) {
                if (ignoredLimit.includes(op)) return;
                if (this.user && this.user.hasPriv(PRIV.PRIV_UNLIMITED_ACCESS)) return;
                const overrideLimit = system.get(`limit.${op}`);
                if (overrideLimit) maxOperations = overrideLimit;
                // deprecated: remove boolean support in future
                if (typeof defaultKey === 'boolean') defaultKey = defaultKey ? '{{user}}' : '{{ip}}';
                const id = defaultKey.replace('{{ip}}', this.request.ip).replace('{{user}}', this.user?._id?.toString() || '0');
                await opcount.inc(op, id, periodSecs, maxOperations);
            },
            renderTitle(str: string) {
                const name = this.ctx.get('setting')?.get('server.name') || system.get('server.name');
                if (this.UiContext.extraTitleContent) return `${this.UiContext.extraTitleContent} - ${this.translate(str)} - ${name}`;
                return `${this.translate(str)} - ${name}`;
            },
        });
        server.httpHandlerMixin({
            async onerror(error: HydroError) {
                if (error instanceof RootDomainRedirect) {
                    this.response.status = 200;
                    this.response.template = null;
                    this.response.body = {};
                    return;
                }
                error.msg ||= () => error.message;
                if (error instanceof UserFacingError && !process.env.DEV) error.stack = '';
                if (!(error instanceof NotFoundError) && !('nolog' in error)) {
                    // eslint-disable-next-line max-len
                    logger.error(`User: ${this.user._id}(${this.user.uname}) ${this.request.method}: /d/${this.domain._id}${this.request.path}`, error.msg(), error.params);
                    if (error.stack) logger.error(error.stack);
                }
                if (this.user?._id === 0 && (error instanceof PermissionError || error instanceof PrivilegeError)) {
                    this.response.redirect = this.url('user_login', {
                        query: {
                            redirect: (this.context.originalPath || this.request.path) + this.context.search,
                        },
                    });
                } else if (!this.contestEntryContext && !this.user._dudoc.join && error instanceof PermissionError) {
                    this.response.redirect = this.url('domain_join', {
                        domainId: 'system',
                        query: {
                            redirect: (this.context.originalPath || this.request.path) + this.context.search,
                            target: this.domain._id,
                        },
                    });
                } else {
                    this.response.status = error instanceof UserFacingError ? error.code : 500;
                    this.response.template = error instanceof UserFacingError ? 'error.html' : 'bsod.html';
                    this.response.body = {
                        UserFacingError,
                        error: {
                            message: error.msg(), stack: errorMessage(error.stack || ''),
                            params: error.params, name: error.name, code: error.code,
                        },
                        _rawError: error,
                    };
                }
            },
        });
        server.wsHandlerMixin({
            async onerror(err: HydroError) {
                if (![NotFoundError, PrivilegeError, PermissionError].some((i) => err instanceof i) || this.user?._id !== 0) {
                    const msg = 'msg' in err ? err.msg() : (err as any)?.message || '';
                    logger.error(`Path:${this.request.path}, User:${this.user?._id}(${this.user?.uname})`, msg, err.params);
                    logger.error(err);
                }
                if (err instanceof UserFacingError) err.stack = this.request.path;
                this.send({
                    error: {
                        name: err.name,
                        params: err.params || [],
                    },
                });
                this.close(4000, err.toString());
            },
        });

        on('handler/create', async (h) => {
            h.user = h.context.HydroContext.user as any;
            h.domain = h.context.HydroContext.domain as any;
            h.translate = h.translate.bind(h);
            h.url = h.url.bind(h);
            h.ctx = h.ctx.extend({ domain: h.domain });
        });
        on('handler/create/http', async (h) => {
            if (isScratchDomain(h.domain) && isOjDomainPath(h.request.path)) {
                const route = scratchObjectiveRoute(h.request.path);
                if (!route || !h.user.hasPerm(PERM.PERM_EDIT_DOMAIN)) throw new NotFoundError(h.request.path);
                if ('pid' in route) {
                    const problem = require('../model/problem').default;
                    const doc = await problem.get(h.domain._id, route.pid, ['objectiveKind', 'objectivePaper']);
                    if (!doc?.objectiveKind && !doc?.objectivePaper) throw new NotFoundError(h.request.path);
                    if (!['GET', 'HEAD'].includes(h.request.method.toUpperCase())
                        && ((route.action !== 'edit' && route.action !== 'files')
                            || (route.action === 'files' && (h.request.body.type !== 'additional_file'
                                || !['upload_file', 'rename_files', 'delete_files', 'get_links'].includes(h.request.body.operation))))) {
                        throw new NotFoundError(h.request.path);
                    }
                }
            }
            // The class-time writer authenticates its scoped secret independently
            // of any unrelated browser session; all other routes retain this gate.
            const workspaceAccess = isClassTimeIngestionRequest(h.request.path, h.request.method)
                ? { allowed: true, redirect: '' } : await resolveWorkspaceAccess(h.context);
            const rootRedirect = await getRootDomainRedirect(h, workspaceAccess.allowed);
            if (rootRedirect) {
                h.response.redirect = rootRedirect;
                throw new RootDomainRedirect();
            }
            // A teacher may own a classroom without a membership in its workspace. Keep normal workspace
            // boundaries everywhere else and only render panel chrome from a classroom they can see or manage.
            const panelRead = ['GET', 'HEAD'].includes(h.request.method.toUpperCase());
            const panelPath = h.request.path === '/manage/domains' || (panelRead && ['/manage', '/manage/dashboard'].includes(h.request.path));
            if (panelPath && (!workspaceAccess.allowed || (!h.user.hasPerm(PERM.PERM_VIEW) && !h.user.hasPriv(PRIV.PRIV_VIEW_ALL_DOMAIN)))) {
                const owned = await teacherManagedDomains(h);
                if (owned.some(d => d._id === h.domain._id)) workspaceAccess.allowed = true;
                else if (panelRead && owned.length) {
                    h.response.redirect = h.url('manage_domains', {
                        domainId: owned[0]._id, query: h.request.query.targetDomain ? { targetDomain: h.request.query.targetDomain } : {},
                    });
                    throw new RootDomainRedirect();
                } else h.checkPerm(PERM.PERM_VIEW);
            }
            if (!workspaceAccess.allowed) {
                if (workspaceAccess.redirect) h.response.redirect = workspaceAccess.redirect;
                throw new NotFoundError(h.args.domainId);
            }
            if (!argv.options.benchmark && !h.notUsage) await h.limitRate('global', 5, 100);
            h.loginMethods = Object.entries(oauth.providers)
                .filter(([_, v]) => !v.hidden)
                .map(([k, v]) => ({
                    id: k,
                    icon: v.icon,
                    text: v.text,
                    name: v.name,
                }));
            if (!h.user.hasPriv(PRIV.PRIV_USER_PROFILE) && !isGuestAccessiblePath(h.request.path, h.request.method)) {
                h.checkPriv(PRIV.PRIV_USER_PROFILE);
            }
            if ((!('noCheckPermView' in h) || !h.noCheckPermView) && !h.user.hasPriv(PRIV.PRIV_VIEW_ALL_DOMAIN)) h.checkPerm(PERM.PERM_VIEW);
            if (h.context.pendingError) throw h.context.pendingError;
            const { resolveContestEntry } = require('../lib/contest_entry');
            await resolveContestEntry(h);
        });
        const signedInConnections = new Set<ConnectionHandlerOriginal>();
        on('user/account-disabled', (uid, version) => {
            for (const h of signedInConnections) {
                if (h.user._id === uid && (h.session.accountSessionVersion ?? 0) < version) {
                    h.close(4003, 'Account disabled');
                }
            }
        });
        on('handler/create/ws', async (h) => {
            if (h.session._id && h.user._id > 1) {
                h.ctx.effect(() => {
                    signedInConnections.add(h);
                    return () => { signedInConnections.delete(h); };
                });
                // A deactivation may have arrived between session lookup and connection registration.
                const session = await token.get(h.session._id, token.TYPE_SESSION);
                if (!session || session.uid !== h.user._id || +session.expireAt <= Date.now()
                    || (session.accountSessionVersion ?? 0) !== (h.session.accountSessionVersion ?? 0)) {
                    throw new PrivilegeError(PRIV.PRIV_USER_PROFILE);
                }
            }
            if (isScratchDomain(h.domain) && isOjDomainPath(h.request.path)) throw new NotFoundError(h.request.path);
            const workspaceAccess = await resolveWorkspaceAccess(h.context);
            if (!workspaceAccess.allowed) throw new NotFoundError(h.args.domainId);
            if (h.context.pendingError) throw h.context.pendingError;
            const { resolveContestEntry } = require('../lib/contest_entry');
            await resolveContestEntry(h);
        });
    });
}
