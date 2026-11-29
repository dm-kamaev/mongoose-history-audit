import 'reflect-metadata';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { KafkaContext, RmqContext } from '@nestjs/microservices';
import { Observable } from 'rxjs';
import { AuditTrailInterceptor } from '../../src/nest/audit_trail.interceptor';
import { AUDIT_TRAIL_KEY, AuditTrailOptions, createAuditTrailDecorator } from '../../src/nest/audit_trail.decorator';
import { AuditError } from '../../src/context/errors';
import { getAuditContext, isKnownSource, resetAuditSources } from '../../src/context/user_context';

class FakeController {}

function make_context(partial: {
    type: string;
    handler?: any;
    request?: any;
    args?: any[];
    rpc_context?: any;
    ws_data?: any;
}): ExecutionContext {
    return {
        getHandler: () => partial.handler ?? (() => undefined),
        getClass: () => FakeController,
        getType: () => partial.type,
        switchToHttp: () => ({ getRequest: () => partial.request, getResponse: () => ({}) }),
        switchToRpc: () => ({ getData: () => undefined, getContext: () => partial.rpc_context }),
        switchToWs: () => ({ getData: () => partial.ws_data, getClient: () => undefined }),
        getArgs: () => partial.args ?? [],
        getArgByIndex: (index: number) => (partial.args ?? [])[index],
    } as unknown as ExecutionContext;
}

function decorate(handler: any, options: AuditTrailOptions): any {
    Reflect.defineMetadata(AUDIT_TRAIL_KEY, options, handler);
    return handler;
}

/** Runs `intercept()` and returns the audit context visible inside the handler. */
async function context_inside_handler(interceptor: AuditTrailInterceptor, context: ExecutionContext): Promise<any> {
    let seen: any;
    const next = {
        handle: () =>
            new Observable(subscriber => {
                seen = getAuditContext();
                subscriber.next({});
                subscriber.complete();
            }),
    };
    (await interceptor.intercept(context, next as any)).subscribe();
    return seen;
}

describe('AuditTrailInterceptor — transport-aware createAuditContext seam', () => {
    let interceptor: AuditTrailInterceptor;

    beforeEach(() => {
        interceptor = new AuditTrailInterceptor(new Reflector());
    });

    afterEach(() => resetAuditSources());

    it('http: enabled, req.user convention, source http', async () => {
        const handler = decorate(() => undefined, {});
        const context = make_context({ type: 'http', handler, request: { user: { _id: '64e5faee64e5faee64e5faee' } } });

        const seen = await context_inside_handler(interceptor, context);
        expect(seen).toEqual({ enabled: true, modifiedBy: '64e5faee64e5faee64e5faee', source: 'http' });
    });

    it('http without metadata: explicitly disabled (no leak)', async () => {
        const context = make_context({ type: 'http', request: { user: { _id: 'x' } } });

        const seen = await context_inside_handler(interceptor, context);
        expect(seen.enabled).toBe(false);
    });

    it('rpc: default is a system record with source rpc', async () => {
        const handler = decorate(() => undefined, {});
        const context = make_context({ type: 'rpc', handler });

        const seen = await context_inside_handler(interceptor, context);
        expect(seen).toEqual({ enabled: true, modifiedBy: null, source: 'rpc' });
    });

    it('rpc custom getModifiedBy reads a metadata header (userland extraction)', async () => {
        const handler = decorate(() => undefined, {
            getModifiedBy: ctx => ctx.switchToRpc().getContext()?.get('x-user-id')?.[0] ?? null,
        });
        const rpc_context = { get: (key: string) => (key === 'x-user-id' ? ['user-from-grpc'] : []) };
        const context = make_context({ type: 'rpc', handler, rpc_context });

        const seen = await context_inside_handler(interceptor, context);
        expect(seen).toEqual({ enabled: true, modifiedBy: 'user-from-grpc', source: 'rpc' });
    });

    it('awaits an async getModifiedBy extractor before the handler runs', async () => {
        const handler = decorate(() => undefined, {
            getModifiedBy: async ctx => {
                await Promise.resolve();
                return `async-${ctx.getType()}`;
            },
        });
        const context = make_context({ type: 'rpc', handler });

        const seen = await context_inside_handler(interceptor, context);
        expect(seen).toEqual({ enabled: true, modifiedBy: 'async-rpc', source: 'rpc' });
    });

    it('ws: default is a system record with source ws', async () => {
        const handler = decorate(() => undefined, {});
        const context = make_context({ type: 'ws', handler, ws_data: { hello: 1 } });

        const seen = await context_inside_handler(interceptor, context);
        expect(seen).toEqual({ enabled: true, modifiedBy: null, source: 'ws' });
    });

    it('graphql: extracts user from the Apollo { req } context (resolver arg 3)', async () => {
        const handler = decorate(() => undefined, {});
        const gql_context = { req: { user: { id: '64e5faee64e5faee64e5faee' } } };
        const context = make_context({ type: 'graphql', handler, args: [{}, {}, gql_context] });

        const seen = await context_inside_handler(interceptor, context);
        expect(seen).toEqual({ enabled: true, modifiedBy: '64e5faee64e5faee64e5faee', source: 'graphql' });
    });

    it('source option overrides the transport default (built-in needs no registration)', async () => {
        const handler = decorate(() => undefined, { source: 'graphql' });
        const context = make_context({ type: 'http', handler, request: {} });

        const seen = await context_inside_handler(interceptor, context);
        expect(seen.source).toBe('graphql');
    });

    it('source option with an unregistered name rejects with AuditError', async () => {
        const handler = decorate(() => undefined, { source: 'nope' });
        const context = make_context({ type: 'http', handler, request: {} });

        await expect(interceptor.intercept(context, { handle: () => new Observable() } as any)).rejects.toThrow(AuditError);
    });

    it('unknown transport type falls back to null modifiedBy / source http', async () => {
        const handler = decorate(() => undefined, {});
        const context = make_context({ type: 'weird-future-transport', handler });

        const seen = await context_inside_handler(interceptor, context);
        expect(seen).toEqual({ enabled: true, modifiedBy: null, source: 'http' });
    });

    it('subclass override replaces one transport and falls back to super for the rest', async () => {
        class CustomInterceptor extends AuditTrailInterceptor {
            protected createAuditContext(context: ExecutionContext, options?: AuditTrailOptions) {
                if (context.getType() === 'rpc') {
                    return { enabled: true, modifiedBy: 'from-subclass', source: 'rpc' as const };
                }
                return super.createAuditContext(context, options);
            }
        }
        const custom = new CustomInterceptor(new Reflector());

        const rpc_handler = decorate(() => undefined, {});
        const rpc_seen = await context_inside_handler(custom, make_context({ type: 'rpc', handler: rpc_handler }));
        expect(rpc_seen).toEqual({ enabled: true, modifiedBy: 'from-subclass', source: 'rpc' });

        const http_handler = decorate(() => undefined, {});
        const http_seen = await context_inside_handler(
            custom,
            make_context({ type: 'http', handler: http_handler, request: { user: { id: 'http-id' } } }),
        );
        expect(http_seen).toEqual({ enabled: true, modifiedBy: 'http-id', source: 'http' });
    });

    it('getModifiedBy receives the whole ExecutionContext (http branch)', async () => {
        const handler = decorate(() => undefined, {
            getModifiedBy: ctx => `${ctx.getType()}:${ctx.switchToHttp().getRequest()?.headers?.['x-tenant']}`,
        });
        const context = make_context({ type: 'http', handler, request: { headers: { 'x-tenant': 'acme' } } });

        const seen = await context_inside_handler(interceptor, context);
        expect(seen.modifiedBy).toBe('http:acme');
    });
});

describe('createAuditTrailDecorator (preset factory)', () => {
    let interceptor: AuditTrailInterceptor;

    beforeEach(() => {
        interceptor = new AuditTrailInterceptor(new Reflector());
    });

    afterEach(() => resetAuditSources());

    function apply_preset(preset: ReturnType<typeof createAuditTrailDecorator>, per_call?: AuditTrailOptions): any {
        const method = function () {};
        preset(per_call)(FakeController.prototype, 'handle', { value: method } as any);
        return method;
    }

    it('bakes source + getModifiedBy and self-registers the source (no startup call)', async () => {
        const GrpcFrontAuditTrail = createAuditTrailDecorator({
            source: 'grpc(front)',
            getModifiedBy: ctx => ctx.switchToRpc().getContext()?.get('x-user')?.[0] ?? null,
        });
        const handler = apply_preset(GrpcFrontAuditTrail);
        expect(isKnownSource('grpc(front)')).toBe(true);

        const context = make_context({ type: 'rpc', handler, rpc_context: { get: () => ['user-1'] } });
        expect(await context_inside_handler(interceptor, context)).toEqual({
            enabled: true,
            modifiedBy: 'user-1',
            source: 'grpc(front)',
        });
    });

    it('per-call options override baked defaults and self-register their source too', async () => {
        const preset = createAuditTrailDecorator({ source: 'grpc(front)' });
        const handler = apply_preset(preset, { source: 'weird-override' });
        expect(isKnownSource('weird-override')).toBe(true);

        const context = make_context({ type: 'rpc', handler });
        expect((await context_inside_handler(interceptor, context)).source).toBe('weird-override');
    });

    it('keeps the baked getModifiedBy when only source is overridden per call', async () => {
        const preset = createAuditTrailDecorator({ getModifiedBy: () => 'baked-user' });
        const handler = apply_preset(preset, { source: 'rpc' });

        const context = make_context({ type: 'rpc', handler });
        expect(await context_inside_handler(interceptor, context)).toEqual({
            enabled: true,
            modifiedBy: 'baked-user',
            source: 'rpc',
        });
    });
});

describe('AuditTrailInterceptor — real Nest microservice contexts (Kafka / RabbitMQ)', () => {
    let interceptor: AuditTrailInterceptor;

    beforeEach(() => {
        interceptor = new AuditTrailInterceptor(new Reflector());
    });

    afterEach(() => resetAuditSources());

    /** Mirrors Nest's real invocation: handler(packet.data, context) with type 'rpc'. */
    function rpc_context(payload: any, transport_context: any, handler: any): ExecutionContext {
        const host = new ExecutionContextHost([payload, transport_context], FakeController, handler);
        host.setType('rpc');
        return host as unknown as ExecutionContext;
    }

    it('Kafka: x-user-id from KafkaContext.getMessage().headers (async extractor)', async () => {
        const handler = decorate(() => undefined, {
            source: 'kafka',
            getModifiedBy: async ctx => ctx.switchToRpc().getContext().getMessage()?.headers?.['x-user-id'] ?? null,
        });
        const kafka_message = {
            topic: 'orders',
            partition: 0,
            offset: '5',
            key: Buffer.from('k'),
            value: Buffer.from('{}'),
            headers: { 'x-user-id': '64e5faee64e5faee64e5faee' },
            timestamp: '1700000000000',
            attributes: 0,
        };
        const context = rpc_context({ ignored: true }, new KafkaContext([kafka_message, 0, 'orders'] as any), handler);

        const seen = await context_inside_handler(interceptor, context);
        expect(seen).toEqual({ enabled: true, modifiedBy: '64e5faee64e5faee64e5faee', source: 'kafka' });
    });

    it('RabbitMQ: x-user-id from RmqContext.getMessage().properties.headers', async () => {
        const handler = decorate(() => undefined, {
            source: 'rabbitmq',
            getModifiedBy: ctx => ctx.switchToRpc().getContext().getMessage()?.properties?.headers?.['x-user-id'] ?? null,
        });
        const rmq_message = { fields: {}, properties: { headers: { 'x-user-id': 'user-from-rmq' } }, payload: '{}' };
        const context = rpc_context({ any: 'payload' }, new RmqContext([rmq_message, 'orders', 'orders.created']), handler);

        const seen = await context_inside_handler(interceptor, context);
        expect(seen).toEqual({ enabled: true, modifiedBy: 'user-from-rmq', source: 'rabbitmq' });
    });

    it('Kafka: id from the message body via getData()', async () => {
        const handler = decorate(() => undefined, {
            source: 'kafka',
            getModifiedBy: ctx => ctx.switchToRpc().getData()?.user_id ?? null,
        });
        const kafka_message = {
            topic: 'orders',
            partition: 0,
            offset: '6',
            key: null,
            value: Buffer.from('{}'),
            headers: {},
            timestamp: '1700000000000',
            attributes: 0,
        };
        const context = rpc_context({ user_id: 'body-user' }, new KafkaContext([kafka_message, 0, 'orders'] as any), handler);

        const seen = await context_inside_handler(interceptor, context);
        expect(seen).toEqual({ enabled: true, modifiedBy: 'body-user', source: 'kafka' });
    });
});
