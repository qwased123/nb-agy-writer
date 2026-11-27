import {Type} from "typebox";

import {defineRemoteService, defineServiceKey, fail, ok, provideRemote} from "@notnotype/nb-plugin-sdk";

import {agyWorldBridgeContract, plugin} from "../shared/contracts";

export interface CurrentProjectInfo {
    readonly id: string;
    readonly name: string;
    readonly generation?: number;
    readonly root: string;
}

/**
 * Optional mirror of NeuroBook's host capability `nbook/current-project`.
 * Resolved with `required: false` so upgrades never break core plugin startup.
 */
export const currentProjectKey = defineServiceKey<CurrentProjectInfo>("nbook/current-project");

const EmptyObj = Type.Object({}, {additionalProperties: false});
const Mode = Type.Union([Type.Literal("actual"), Type.Literal("planned")]);
const OptStr = Type.Optional(Type.String());
const OptBool = Type.Optional(Type.Boolean());
const OptLimit = Type.Optional(Type.Integer({minimum: 1, maximum: 500}));
const Out = Type.Unknown();

// Note: Intentionally omit `additionalProperties: false` on error schemas
// so extra fields returned by `nbook.canon/world` (e.g. `revisions`, `problems`, `current`) pass through.
const CanonFailureSchema = Type.Object({code: Type.String()});
const PlotFailureSchema = Type.Object({code: Type.String()});

const canonErrors = {canon: CanonFailureSchema};
const plotErrors = {plot: PlotFailureSchema};

/**
 * Mirror of NeuroBook v0.18.0 internal `nbook.canon/world` remote contract (v2).
 */
export const canonWorldContractMirror = defineRemoteService({
    id: "nbook.canon/world",
    version: 2,
    provider: "project",
    callers: ["browser", "tui", "server"],
    methods: {
        chapters: {
            input: Type.Object({view: OptStr}, {additionalProperties: false}),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        components: {
            input: Type.Object({view: OptStr}, {additionalProperties: false}),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        lines: {
            input: EmptyObj,
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        tree: {
            input: Type.Object(
                {
                    parent: Type.Union([Type.String(), Type.Null()]),
                    position: Type.Optional(Type.Unknown()),
                    mode: Type.Optional(Mode),
                    cursor: OptStr,
                    limit: OptLimit,
                    view: OptStr,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        findEntries: {
            input: Type.Object(
                {
                    query: Type.String({maxLength: 200}),
                    kinds: Type.Optional(Type.Array(Type.String(), {maxItems: 50})),
                    types: Type.Optional(Type.Array(Type.String(), {maxItems: 50})),
                    position: Type.Optional(Type.Unknown()),
                    cursor: OptStr,
                    limit: OptLimit,
                    view: OptStr,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        entry: {
            input: Type.Object(
                {
                    id: Type.String(),
                    position: Type.Optional(Type.Unknown()),
                    mode: Mode,
                    withOrigins: OptBool,
                    withChangedAt: OptBool,
                    view: OptStr,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        render: {
            input: Type.Object(
                {
                    entry: Type.String(),
                    position: Type.Optional(Type.Unknown()),
                    mode: Mode,
                    audience: Type.Union([Type.Literal("author"), Type.Literal("agent")]),
                    block: OptStr,
                    view: OptStr,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        origins: {
            input: Type.Object(
                {
                    at: Type.Unknown(),
                    position: Type.Optional(Type.Unknown()),
                    mode: Mode,
                    cursor: OptStr,
                    limit: OptLimit,
                    view: OptStr,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        revisions: {
            input: Type.Object(
                {
                    filter: Type.Optional(Type.Unknown()),
                    cursor: OptStr,
                    limit: OptLimit,
                    view: OptStr,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        revision: {
            input: Type.Object({id: Type.String(), view: OptStr}, {additionalProperties: false}),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        outcome: {
            input: Type.Object({requestId: Type.String()}, {additionalProperties: false}),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        changes: {
            input: Type.Object(
                {
                    filter: Type.Optional(Type.Unknown()),
                    cursor: OptStr,
                    limit: OptLimit,
                    view: OptStr,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        pending: {
            input: Type.Object(
                {
                    position: Type.Optional(Type.Unknown()),
                    mode: Type.Optional(Mode),
                    group: Type.Optional(
                        Type.Union([Type.Literal("pending"), Type.Literal("hints"), Type.Literal("handled")]),
                    ),
                    cursor: OptStr,
                    limit: OptLimit,
                    view: OptStr,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        decisions: {
            input: Type.Object(
                {
                    status: Type.Optional(
                        Type.Union([
                            Type.Literal("pending"),
                            Type.Literal("decided"),
                            Type.Literal("superseded"),
                            Type.Literal("dropped"),
                        ]),
                    ),
                    about: Type.Optional(Type.Unknown()),
                    cursor: OptStr,
                    limit: OptLimit,
                    view: OptStr,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: canonErrors,
        },
        editEntries: {
            input: Type.Object(
                {
                    input: Type.Unknown(),
                    token: OptStr,
                    view: OptStr,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "write",
            errors: canonErrors,
        },
        revert: {
            input: Type.Object(
                {
                    revision: Type.String(),
                    withDependents: Type.Boolean(),
                    requestId: Type.String({minLength: 1}),
                    by: Type.Unknown(),
                    title: OptStr,
                    authorizations: Type.Optional(Type.Unknown()),
                    token: OptStr,
                    view: OptStr,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "write",
            errors: canonErrors,
        },
    },
});

/**
 * Mirror of NeuroBook v0.17.0 internal `nbook.plot/world` remote contract.
 */
export const plotWorldContractMirror = defineRemoteService({
    id: "nbook.plot/world",
    version: 1,
    provider: "project",
    callers: ["browser", "tui", "server"],
    methods: {
        knowing: {
            input: Type.Object(
                {
                    person: Type.String(),
                    point: OptStr,
                    position: Type.Optional(Type.Unknown()),
                    mode: Type.Optional(Mode),
                    cursor: OptStr,
                    limit: OptLimit,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: plotErrors,
        },
        experience: {
            input: Type.Object(
                {
                    person: Type.String(),
                    position: Type.Optional(Type.Unknown()),
                    mode: Type.Optional(Mode),
                    cursor: OptStr,
                    limit: OptLimit,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: plotErrors,
        },
        conflicts: {
            input: Type.Object(
                {
                    goal: Type.String(),
                    position: Type.Optional(Type.Unknown()),
                    mode: Type.Optional(Mode),
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: plotErrors,
        },
        ledger: {
            input: Type.Object(
                {
                    position: Type.Optional(Type.Unknown()),
                    mode: Type.Optional(Mode),
                    filter: Type.Optional(Type.Unknown()),
                    cursor: OptStr,
                    limit: OptLimit,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: plotErrors,
        },
        goals: {
            input: Type.Object(
                {
                    position: Type.Optional(Type.Unknown()),
                    mode: Type.Optional(Mode),
                    filter: Type.Optional(Type.Unknown()),
                    cursor: OptStr,
                    limit: OptLimit,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: plotErrors,
        },
        decisionsFor: {
            input: Type.Object(
                {
                    chapter: Type.String(),
                    mode: Type.Optional(Mode),
                    cursor: OptStr,
                    limit: OptLimit,
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: plotErrors,
        },
        beforeWriting: {
            input: Type.Object({chapter: Type.String()}, {additionalProperties: false}),
            output: Out,
            effect: "read",
            errors: plotErrors,
        },
        brief: {
            input: Type.Object(
                {
                    chapter: Type.String(),
                    outline: Type.String({maxLength: 200_000}),
                    targetWords: Type.Integer({minimum: 1}),
                    limits: Type.Optional(Type.Record(Type.String(), Type.Integer({minimum: 1}))),
                },
                {additionalProperties: false},
            ),
            output: Out,
            effect: "read",
            errors: plotErrors,
        },
    },
});

const CANON_READ_METHODS = new Set([
    "chapters",
    "components",
    "lines",
    "tree",
    "findEntries",
    "entry",
    "render",
    "origins",
    "revisions",
    "revision",
    "outcome",
    "changes",
    "pending",
    "decisions",
]);

const CANON_WRITE_METHODS = new Set(["editEntries", "revert"]);

const PLOT_READ_METHODS = new Set([
    "knowing",
    "experience",
    "conflicts",
    "ledger",
    "goals",
    "decisionsFor",
    "beforeWriting",
    "brief",
]);

export interface WorldFailure {
    readonly code: string;
    readonly detail?: string;
    readonly op?: number;
    readonly inputChanged?: boolean;
    readonly current?: unknown;
    readonly got?: unknown;
    readonly revisions?: ReadonlyArray<{readonly title: string; readonly by: {readonly kind: string}}>;
    readonly problems?: ReadonlyArray<{readonly code: string; readonly message: string; readonly path?: string; readonly op?: number}>;
}

export type WorldCallResult<T = unknown> =
    | {readonly ok: true; readonly value: T}
    | {readonly ok: false; readonly failure: WorldFailure};

export interface WorldBridgeClient {
    readonly canonAvailable: boolean;
    readonly plotAvailable: boolean;
    ensureProbed?(force?: boolean): Promise<void>;
    canonCall<T = unknown>(
        method: string,
        params: Record<string, unknown>,
        isWrite?: boolean,
    ): Promise<WorldCallResult<T>>;
    plotCall<T = unknown>(method: string, params: Record<string, unknown>): Promise<WorldCallResult<T>>;
}

function normalizeRemoteFailure(
    res: {readonly ok: false; readonly code: string; readonly detail?: unknown},
    domainKey: "canon" | "plot",
): {readonly code: string; readonly detail?: string; readonly failure?: unknown} {
    if (res.code === domainKey && res.detail && typeof res.detail === "object") {
        const rec = res.detail as Record<string, unknown>;
        const code = typeof rec.code === "string" ? rec.code : domainKey;
        return {
            code,
            ...(typeof rec.detail === "string" ? {detail: rec.detail} : {}),
            failure: rec,
        };
    }
    const detail = typeof res.detail === "string" ? res.detail : undefined;
    return {
        code: res.code,
        ...(detail ? {detail} : {}),
    };
}

export const agyServerBridgeEntry = plugin.entry({
    id: "server",
    location: "server",
    remoteProvides: [agyWorldBridgeContract],
    activate: (context) => {
        const invokeRemote = async (
            contract: typeof canonWorldContractMirror | typeof plotWorldContractMirror,
            domainKey: "canon" | "plot",
            allowed: ReadonlySet<string>,
            input: {readonly projectId: string; readonly method: string; readonly params: unknown},
            signal: AbortSignal,
        ) => {
            if (!allowed.has(input.method)) {
                return fail("invalid-method", {reason: `不支持的 ${domainKey} 方法: ${input.method}`});
            }
            try {
                const client = context.remote.use(contract).at({project: input.projectId}) as unknown as Record<
                    string,
                    (args: unknown, opts?: {signal?: AbortSignal}) => Promise<
                        | {readonly ok: true; readonly value: unknown}
                        | {readonly ok: false; readonly code: string; readonly detail?: unknown}
                    >
                >;
                const fn = client[input.method];
                if (typeof fn !== "function") {
                    return fail("invalid-method", {reason: `未找到 ${domainKey} 方法: ${input.method}`});
                }
                const paramsObj =
                    input.params && typeof input.params === "object" && !Array.isArray(input.params)
                        ? input.params
                        : {};
                const res = await fn(paramsObj, {signal});
                if (res.ok) {
                    return ok(res.value);
                }
                return fail("world-error", normalizeRemoteFailure(res, domainKey));
            } catch (error) {
                return fail("world-error", {
                    code: "bridge-exception",
                    detail: error instanceof Error ? error.message : String(error),
                });
            }
        };

        return {
            remote: [
                provideRemote(agyWorldBridgeContract, (consumer) => ({
                    methods: {
                        probe: async ({projectId}) => {
                            if (consumer.plugin !== plugin.id) {
                                return fail("wrong-caller", {reason: "unauthorized caller"});
                            }
                            const [canonRes, plotRes] = await Promise.all([
                                context.remote.lookup(canonWorldContractMirror, {project: projectId}),
                                context.remote.lookup(plotWorldContractMirror, {project: projectId}),
                            ]);
                            const unavailableStates = new Set(["blocked", "failed", "stopping", "closed"]);
                            const isProvided = (
                                r: typeof canonRes,
                            ): boolean =>
                                r.ok &&
                                r.value.status === "provided" &&
                                !unavailableStates.has(r.value.state);
                            return ok({
                                canonAvailable: isProvided(canonRes),
                                plotAvailable: isProvided(plotRes),
                            });
                        },
                        canonRead: async (input, {signal}) => {
                            if (consumer.plugin !== plugin.id) {
                                return fail("wrong-caller", {reason: "unauthorized caller"});
                            }
                            return invokeRemote(canonWorldContractMirror, "canon", CANON_READ_METHODS, input, signal);
                        },
                        canonWrite: async (input, {signal}) => {
                            if (consumer.plugin !== plugin.id) {
                                return fail("wrong-caller", {reason: "unauthorized caller"});
                            }
                            return invokeRemote(canonWorldContractMirror, "canon", CANON_WRITE_METHODS, input, signal);
                        },
                        plotRead: async (input, {signal}) => {
                            if (consumer.plugin !== plugin.id) {
                                return fail("wrong-caller", {reason: "unauthorized caller"});
                            }
                            return invokeRemote(plotWorldContractMirror, "plot", PLOT_READ_METHODS, input, signal);
                        },
                    },
                    events: {},
                })),
            ],
        };
    },
});

export function unwrapBridgeResult<T>(
    res:
        | {readonly ok: true; readonly value: unknown}
        | {readonly ok: false; readonly code: string; readonly detail?: unknown},
): WorldCallResult<T> {
    if (res.ok) {
        return {ok: true, value: res.value as T};
    }
    if (res.code === "world-error" && res.detail && typeof res.detail === "object") {
        const rec = res.detail as Record<string, unknown>;
        if (rec.failure && typeof rec.failure === "object") {
            const inner = rec.failure as Record<string, unknown>;
            return {
                ok: false,
                failure: {
                    ...(inner as unknown as WorldFailure),
                    code: typeof inner.code === "string" ? inner.code : String(rec.code ?? "world-error"),
                },
            };
        }
        return {
            ok: false,
            failure: {
                code: typeof rec.code === "string" ? rec.code : "world-error",
                ...(typeof rec.detail === "string" ? {detail: rec.detail} : {}),
            },
        };
    }
    const detailText =
        typeof res.detail === "string"
            ? res.detail
            : res.detail && typeof res.detail === "object" && typeof (res.detail as {reason?: unknown}).reason === "string"
              ? (res.detail as {reason: string}).reason
              : undefined;
    return {
        ok: false,
        failure: {
            code: res.code,
            ...(detailText ? {detail: detailText} : {}),
        },
    };
}
