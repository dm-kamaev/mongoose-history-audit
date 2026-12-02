import 'reflect-metadata';
import { Controller, ExecutionContext, INestApplication, Post } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { KafkaContext } from '@nestjs/microservices';
import { Observable } from 'rxjs';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import Fastify from 'fastify';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AuditTrail, AuditTrailInterceptor } from '../../src/nest';
import { AUDIT_TRAIL_KEY } from '../../src/nest/audit_trail.decorator';
import { createAuditContextHook } from '../../src/fastify';
import { auditTrailPlugin } from '../../src/plugin/audit_trail_plugin';
import { runWithAuditContext, resetAuditContextResolver, resetAuditSources } from '../../src/context/user_context';
import { HISTORY_COLLECTION, clean_history, make_schema, model_for, read_history, start_db, stop_db } from '../helpers/db';
import { run_scenario, ScenarioSummary, GOLDEN_USER, RPC_IDS } from './scenario';
import { normalize_records } from './normalize';

jest.setTimeout(120000);

const DRIVERS = ['mongoose', 'nest', 'fastify'] as const;
type Driver = (typeof DRIVERS)[number];

const EXPECTED_DIR = join(__dirname, 'expected');
const OUT_DIR = join(__dirname, 'out');
const UPDATE_GOLDEN = Boolean(process.env.UPDATE_GOLDEN);

const identity = <T>(fn: () => Promise<T>): Promise<T> => fn();

let nest_model_factory: () => any = () => {
    throw new Error('nest model not set');
};
let fastify_model_factory: () => any = () => {
    throw new Error('fastify model not set');
};
let nest_app: INestApplication;
let fastify_app: ReturnType<typeof Fastify>;

function fresh_golden_model(snapshot: boolean) {
    const schema = make_schema();
    schema.plugin(
        auditTrailPlugin,
        snapshot
            ? { historyCollectionName: HISTORY_COLLECTION, diffOnly: false }
            : {
                  historyCollectionName: HISTORY_COLLECTION,
                  omitPaths: ['secret'],
                  metadata: { tag: ({ current_document }: any) => `tag:${current_document?.name ?? ''}` },
              },
    );
    return model_for(schema, 'GoldenAudit');
}

@Controller()
class GoldenController {
    @Post('ops')
    @AuditTrail({ getModifiedBy: async () => GOLDEN_USER })
    async ops() {
        return run_scenario(nest_model_factory(), identity, {});
    }

    @Post('snap')
    @AuditTrail({ getModifiedBy: async () => GOLDEN_USER })
    async snap() {
        return run_scenario(nest_model_factory(), identity, { snapshot: true });
    }
}

async function run_pass(driver: Driver, Model: any, snapshot: boolean): Promise<{ records: any[]; summary: ScenarioSummary }> {
    switch (driver) {
        case 'mongoose': {
            const summary = await run_scenario(
                Model,
                fn => runWithAuditContext({ enabled: true, modifiedBy: GOLDEN_USER, source: 'http' }, fn),
                { snapshot },
            );
            return { records: await read_history(), summary };
        }
        case 'nest': {
            nest_model_factory = () => Model;
            const res = await request(nest_app.getHttpServer()).post(snapshot ? '/snap' : '/ops');
            expect(res.status).toBe(201);
            return { records: await read_history(), summary: res.body as ScenarioSummary };
        }
        case 'fastify': {
            fastify_model_factory = () => Model;
            const res = await fastify_app.inject({ method: 'POST', url: snapshot ? '/snap' : '/ops' });
            expect(res.statusCode).toBe(200);
            return { records: await read_history(), summary: JSON.parse(res.body) as ScenarioSummary };
        }
    }
}

async function driver_dump(driver: Driver): Promise<{ records: any[]; summary: ScenarioSummary }> {
    const raw: any[] = [];
    let summary: ScenarioSummary = { unregistered_error: null };
    for (const snapshot of [false, true]) {
        resetAuditContextResolver();
        resetAuditSources();
        await clean_history();
        const Model = fresh_golden_model(snapshot);
        // clear leftover documents from a previous driver/pass — no audit
        // context is open here, so this delete writes no history
        await Model.deleteMany({});
        const pass = await run_pass(driver, Model, snapshot);
        raw.push(...pass.records);
        if (!snapshot) {
            summary = pass.summary;
        }
    }
    return { records: normalize_records(raw), summary };
}

function make_rpc_context(handler: any): ExecutionContext {
    return {
        getHandler: () => handler,
        getClass: () => class {},
        getType: () => 'rpc',
        switchToHttp: () => ({ getRequest: () => ({}), getResponse: () => ({}) }),
        switchToRpc: () => ({
            getData: () => ({}),
            getContext: () => new KafkaContext([{} as any, 0, 'golden', {} as any, async () => {}, {} as any]),
        }),
        switchToWs: () => ({ getData: () => ({}), getClient: () => ({}) }),
        getArgs: () => [],
        getArgByIndex: () => undefined,
        getArg: () => undefined,
        switchToArgs: () => [],
    } as unknown as ExecutionContext;
}

/** Drives the same mini scenario through the transport-aware interceptor (Kafka/RPC). */
async function nest_rpc_dump(): Promise<any[]> {
    resetAuditContextResolver();
    resetAuditSources();
    await clean_history();
    const Model = fresh_golden_model(false);
    await Model.deleteMany({});

    const interceptor = new AuditTrailInterceptor(new Reflector());
    const handler = (() => run_scenario(Model, identity, { snapshot: true, ids: RPC_IDS })) as any;
    Reflect.defineMetadata(AUDIT_TRAIL_KEY, {}, handler);

    let scenario_done: Promise<any> = Promise.resolve();
    const next = {
        handle: () =>
            new Observable(subscriber => {
                scenario_done = (async () => {
                    try {
                        const value = await handler();
                        subscriber.next(value);
                        subscriber.complete();
                        return value;
                    } catch (err) {
                        subscriber.error(err);
                        return undefined;
                    }
                })();
            }),
    };

    const observable = (await interceptor.intercept(make_rpc_context(handler), next as any)) as Observable<any>;
    await new Promise<void>((resolve, reject) => {
        observable.subscribe({ next: () => {}, error: reject, complete: resolve });
    });
    await scenario_done;

    return normalize_records(await read_history());
}

describe('golden outputs', () => {
    const dumps: Partial<Record<Driver, any[]>> = {};
    const summaries: Partial<Record<Driver, ScenarioSummary>> = {};
    let rpc_dump: any[] = [];

    beforeAll(async () => {
        await start_db();

        const module_ref = await Test.createTestingModule({
            controllers: [GoldenController],
            providers: [AuditTrailInterceptor],
        }).compile();
        nest_app = module_ref.createNestApplication();
        nest_app.useGlobalInterceptors(nest_app.get(AuditTrailInterceptor));
        await nest_app.init();

        fastify_app = Fastify();
        fastify_app.addHook('onRequest', createAuditContextHook({ getModifiedBy: () => GOLDEN_USER }));
        fastify_app.post('/ops', async () => run_scenario(fastify_model_factory(), identity, {}));
        fastify_app.post('/snap', async () => run_scenario(fastify_model_factory(), identity, { snapshot: true }));
        await fastify_app.ready();

        for (const driver of DRIVERS) {
            const dump = await driver_dump(driver);
            dumps[driver] = dump.records;
            summaries[driver] = dump.summary;
        }
        rpc_dump = await nest_rpc_dump();
    });

    afterAll(async () => {
        await nest_app.close();
        await fastify_app.close();
        await stop_db();
    });

    it('mongoose, nest and fastify produce identical normalized history', () => {
        expect(dumps.nest).toEqual(dumps.mongoose);
        expect(dumps.fastify).toEqual(dumps.mongoose);
    });

    it('unregistered source throws AuditError and writes nothing extra', () => {
        for (const driver of DRIVERS) {
            expect(summaries[driver]?.unregistered_error).toContain('Unknown audit source "nope"');
        }
    });

    it('matches the committed golden files', () => {
        mkdirSync(OUT_DIR, { recursive: true });
        for (const name of [...DRIVERS, 'nest-rpc']) {
            const dump = name === 'nest-rpc' ? rpc_dump : dumps[name as Driver];
            const serialized = JSON.stringify(dump, null, 4) + '\n';
            writeFileSync(join(OUT_DIR, `${name}.json`), serialized);

            const expected_path = join(EXPECTED_DIR, `${name}.json`);
            if (UPDATE_GOLDEN) {
                mkdirSync(EXPECTED_DIR, { recursive: true });
                writeFileSync(expected_path, serialized);
            } else {
                expect(JSON.parse(readFileSync(expected_path, 'utf8'))).toEqual(dump);
            }
        }
    });
});
