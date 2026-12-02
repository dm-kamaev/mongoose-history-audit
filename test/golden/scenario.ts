import { Types } from 'mongoose';
import { runWithAuditContext, registerAuditSources } from '../../src/context/user_context';

export const GOLDEN_USER = '64e5faee64e5faee64e5faee';
export const ELEMENT_A = '64f0a1c2cf6d2db7f599b212';
export const ELEMENT_B = '64f0a1c2cf6d2db7f599b213';
export const ELEMENT_C = '64f0a1c2cf6d2db7f599b214';
export const BLOCK = '64f0a1c2cf6d2db7f599b216';

/** Main matrix (pass A) doc ids. */
export const MAIN_IDS = {
    alpha: '64f0a1c2cf6d2db7f599b201',
    beta: '64f0a1c2cf6d2db7f599b202',
    i1: '64f0a1c2cf6d2db7f599b203',
    i2: '64f0a1c2cf6d2db7f599b204',
    bulk: '64f0a1c2cf6d2db7f599b205',
    arr: '64f0a1c2cf6d2db7f599b206',
    secret_doc: '64f0a1c2cf6d2db7f599b207',
    system_doc: '64f0a1c2cf6d2db7f599b208',
    grpc_doc: '64f0a1c2cf6d2db7f599b209',
    kafka_doc: '64f0a1c2cf6d2db7f599b210',
    tx_commit: '64f0a1c2cf6d2db7f599b211',
    tx_rollback: '64f0a1c2cf6d2db7f599b215',
} as const;

/** Snapshot pass (diffOnly: false) doc ids — must not collide with the main pass. */
export const SNAPSHOT_IDS = {
    snap: '64f0a1c2cf6d2db7f599b301',
} as const;

/** Nest RPC (Kafka transport) phase doc ids. */
export const RPC_IDS = {
    snap: '64f0a1c2cf6d2db7f599b401',
} as const;

export type ContextOpener = (fn: () => Promise<any>) => Promise<any>;

export interface ScenarioSummary {
    unregistered_error: string | null;
}

function oid(hex: string): Types.ObjectId {
    return new Types.ObjectId(hex);
}

/**
 * The shared golden scenario. Every driver runs the same operations — only the
 * audit context differs (how `open` wraps the work). Context variants
 * (cron/grpc/kafka/unregistered/transactions) open nested scopes themselves so
 * all drivers record identical history.
 */
export async function run_scenario(
    Model: any,
    open: ContextOpener,
    opts: { snapshot?: boolean; ids?: { snap: string }; summary?: ScenarioSummary } = {},
): Promise<ScenarioSummary> {
    const summary: ScenarioSummary = opts.summary ?? { unregistered_error: null };

    if (opts.snapshot) {
        const snap_id = opts.ids?.snap ?? SNAPSHOT_IDS.snap;
        const doc = await open(() => Model.create({ _id: oid(snap_id), name: 'snap', priority: 1 }));
        await open(() => Model.updateOne({ _id: doc._id }, { $set: { priority: 2 } }));
        await open(() => Model.deleteOne({ _id: doc._id }));
        return summary;
    }

    registerAuditSources('grpc');

    const alpha = await open(() => Model.create({ _id: oid(MAIN_IDS.alpha), name: 'alpha', priority: 1 }));
    await open(() => Model.findByIdAndUpdate(alpha._id, { priority: 2 }));
    await open(() => Model.updateOne({ _id: alpha._id }, { $set: { priority: 10 } }));
    // no-op save → no record
    await open(() => {
        alpha.name = 'alpha';
        return alpha.save();
    });

    await open(async () => {
        const beta = await Model.create({ _id: oid(MAIN_IDS.beta), name: 'beta' });
        await Model.deleteOne({ _id: beta._id });
    });

    await open(() =>
        Model.insertMany([
            { _id: oid(MAIN_IDS.i1), name: 'i1' },
            { _id: oid(MAIN_IDS.i2), name: 'i2' },
        ]),
    );
    await open(() =>
        Model.bulkWrite([
            { insertOne: { document: { _id: oid(MAIN_IDS.bulk), name: 'bulk-new' } } },
            { updateOne: { filter: { _id: alpha._id }, update: { $set: { priority: 9 } } } },
            { deleteOne: { filter: { _id: oid(MAIN_IDS.i2) } } },
        ]),
    );

    await open(() =>
        Model.create({
            _id: oid(MAIN_IDS.arr),
            name: 'arr',
            assignments: [
                { _id: oid(ELEMENT_A), priority: 100 },
                { _id: oid(ELEMENT_B), priority: 200 },
            ],
        }),
    );
    await open(() =>
        Model.findByIdAndUpdate(oid(MAIN_IDS.arr), {
            $set: {
                assignments: [
                    { _id: oid(ELEMENT_A), priority: 150 },
                    { _id: oid(ELEMENT_B), priority: 200 },
                ],
            },
        }),
    );

    // array mutations on the id-keyed subdocument array: add, remove, reorder
    await open(() => Model.updateOne({ _id: oid(MAIN_IDS.arr) }, { $push: { assignments: { _id: oid(ELEMENT_C), priority: 300 } } }));
    await open(() => Model.updateOne({ _id: oid(MAIN_IDS.arr) }, { $pull: { assignments: { _id: oid(ELEMENT_B) } } }));
    await open(() =>
        Model.updateOne(
            { _id: oid(MAIN_IDS.arr) },
            {
                $set: {
                    assignments: [
                        { _id: oid(ELEMENT_C), priority: 300 },
                        { _id: oid(ELEMENT_A), priority: 150 },
                    ],
                },
            },
        ),
    );
    // scalar ObjectId array mutation
    await open(() => Model.updateOne({ _id: oid(MAIN_IDS.arr) }, { $push: { blocks: oid(BLOCK) } }));

    await open(() => Model.create({ _id: oid(MAIN_IDS.secret_doc), name: 'meta', secret: 'hidden' }));

    // context variants — nested scopes override the driver's ambient context
    await runWithAuditContext({ enabled: true, modifiedBy: null, source: 'cron' }, () =>
        Model.create({ _id: oid(MAIN_IDS.system_doc), name: 'system-doc' }),
    );
    await runWithAuditContext({ enabled: true, modifiedBy: GOLDEN_USER, source: 'grpc' }, () =>
        Model.create({ _id: oid(MAIN_IDS.grpc_doc), name: 'grpc-doc' }),
    );
    await runWithAuditContext({ enabled: true, modifiedBy: GOLDEN_USER, source: 'kafka' }, () =>
        Model.create({ _id: oid(MAIN_IDS.kafka_doc), name: 'kafka-doc' }),
    );

    await open(() =>
        Model.db.transaction(async () => {
            await open(() => Model.create({ _id: oid(MAIN_IDS.tx_commit), name: 'tx-commit' }));
        }),
    );
    try {
        await open(() =>
            Model.db.transaction(async () => {
                await open(() => Model.create({ _id: oid(MAIN_IDS.tx_rollback), name: 'tx-rollback' }));
                throw new Error('abort-me');
            }),
        );
    } catch {
        // rollback is the expected outcome — no data, no history
    }

    try {
        await runWithAuditContext({ enabled: true, modifiedBy: GOLDEN_USER, source: 'nope' }, () => Promise.resolve());
    } catch (err) {
        summary.unregistered_error = err instanceof Error ? err.message : String(err);
    }

    return summary;
}
