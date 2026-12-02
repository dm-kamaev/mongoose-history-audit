# Mongoose History Audit

[![Build Status](https://github.com/dm-kamaev/mongoose-history-audit/actions/workflows/test.yml/badge.svg)](https://github.com/dm-kamaev/mongoose-history-audit/actions/workflows/test.yml)
[![Coverage](./badges/coverage.svg)](https://github.com/dm-kamaev/mongoose-history-audit/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/mongoose-history-audit.svg)](https://www.npmjs.com/package/mongoose-history-audit)

Mongoose plugin that intercepts document changes and writes an **audit trail** (diff history) to a dedicated collection. Tracks **who** changed the data via `AsyncLocalStorage` context, with first-class support for **NestJS** (decorators) and **Fastify** (hooks).

- Records `created` / `updated` / `deleted` actions with field-level diffs
- `modified_by` — the id of the person who changed the data
- `source` — the channel that produced the change (`http`, `cron`, `cli`, `rabbitmq`, `kafka`, `rpc`, `ws`, `graphql`, or your own, registered via `registerAuditSources()`)
- Transaction-safe: history commits (or aborts) together with the data
- Zero runtime dependencies

## Install

```sh
npm i mongoose-history-audit mongoose -S
```

## Quick start

```ts
import { Schema } from 'mongoose';
import { auditTrailPlugin } from 'mongoose-history-audit';

const userSchema = new Schema({ name: String, email: String });
userSchema.plugin(auditTrailPlugin, {
    historyCollectionName: 'users_audit_history',
});
```

Every write through Mongoose (`save`, `findOneAndUpdate`, `updateOne/Many`, `deleteOne/Many`, `insertMany`, `bulkWrite`, …) now produces a record in `users_audit_history`.

## How it works

```text
   ┌─ context sources (who / channel) ───────────────────────────────┐
   │ runWithAuditContext · @AuditTrail · Fastify hook · resolver     │
   └────────────────────────────┬────────────────────────────────────┘
                                ▼
   AsyncLocalStorage { enabled, modifiedBy, source }
                                │
   mongoose write ─────────────┤
   (save / update / delete / bulkWrite)
                                ▼
                audit enabled? ── no ──▶ write only, no history
                                │ yes
                                ▼
                1. snapshot old state (pre-hook, same session)
                2. apply the data change
                3. diff old vs new
                                │
                                ▼
                insert into the history collection
                (same transaction as the data change, if any)
                                │
                                ▼
   ┌────────────────────────────────────────────────────────────┐
   │ users_audit_history                                        │
   │ { action, changes, modified_by, source, created_at, … } │
   └────────────────────────────────────────────────────────────┘
```

## Setting `modified_by` (who changed the data)

The audit only runs inside an **active context**. Four ways to activate it, all funneling into one AsyncLocalStorage:

### 1. Explicit scope — works everywhere

```ts
import { runWithAuditContext } from 'mongoose-history-audit';

await runWithAuditContext({ enabled: true, modifiedBy: user.id, source: 'http' }, () => repo.save(doc));
```

### 2. NestJS — automatic from the request

```ts
import { AuditTrail, AuditTrailInterceptor } from 'mongoose-history-audit/nest';

// global interceptor (main.ts / core module)
app.useGlobalInterceptors(app.get(AuditTrailInterceptor));

@Controller('users')
class UserController {
    @Post()
    @AuditTrail() // modifiedBy read from request.user._id ?? request.user.id ?? null
    create() { ... }

    @Patch(':id')
    @AuditTrail({ getModifiedBy: ctx => ctx.switchToHttp().getRequest().accountId }) // custom extraction
    update() { ... }
}
```

Without `@AuditTrail()` the interceptor runs the handler with an explicitly **disabled** context — no leaking between requests.

### 3. Fastify — onRequest hook

```ts
import { createAuditContextHook } from 'mongoose-history-audit/fastify';

// register once — pick a form (not both)
fastify.addHook('onRequest', createAuditContextHook()); // default: request.user?._id ?? request.user.id ?? null
fastify.addHook('onRequest', createAuditContextHook({ getModifiedBy: req => req.accountId, source: 'http' }));

// every mongoose write inside a route handler is now audited:
// the context covers the whole request lifecycle
fastify.post('/users', async (req, reply) => {
    const user = await User.create(req.body);
    reply.code(201).send(user);
    // → users_audit_history: { action: 'created', modified_by: <request.user…>, source: 'http' }
});

fastify.patch('/users/:id', async (req, reply) => {
    const user = await User.findOneAndUpdate({ _id: req.params.id }, req.body, { new: true });
    reply.send(user); // → { action: 'updated', changes: { … } }
});
```

If you already use `@fastify/request-context`, skip the hook and register a `setAuditContextResolver()` reading from it instead.

### 4. App-wide resolver (CLS-based apps)

Methods 1–3 **open a scope** around the work. A resolver does something
different: it registers one global function that the library **calls on
demand** whenever it needs the context and no scope is open
(`scoped → resolver → undefined`):

```ts
import { setAuditContextResolver } from 'mongoose-history-audit';

// register ONCE at startup — the function itself runs on every context read
setAuditContextResolver(() => ({
    enabled: true,
    modifiedBy: currentUserId, // whatever your CLS store holds for this async context
    source: 'http',
}));
```

Use it when the app already keeps the current user in AsyncLocalStorage —
`nestjs-cls`, `@fastify/request-context`, or your own ALS — so no route or hook
needs touching:

```ts
import { requestContext } from '@fastify/request-context';

setAuditContextResolver(() => ({
    enabled: true,
    modifiedBy: requestContext.get('userId'),
    source: 'http',
}));
// every mongoose write in the process is now audited with the current request's user
```

Worth knowing:

- The resolver is registered once, but is invoked **per read** — each call
  returns the values of the _current_ async context, so concurrent requests do
  not mix.
- Scoped contexts (1–3) **always win** over the resolver: inside
  `runWithAuditContext` / `@AuditTrail` / the Fastify hook their values are
  used; the resolver is consulted only when no scope is open.
- `enabled: true` turns auditing on **process-wide**, not just per request — a
  background write outside any request is audited too (typically with
  `modified_by: null`).
- A throwing resolver is treated as "no context" (auditing off for that write),
  so a missing CLS store cannot crash a write.

> **Warning — NestJS + global `AuditTrailInterceptor`: the resolver is bypassed.**
> The interceptor opens a scope for **every** request (enabled for `@AuditTrail`
> handlers, explicitly disabled otherwise) and a scope always wins — so during
> request handling `resolver?.()` is never reached; undecorated routes are not
> audited at all. With the interceptor registered, read the CLS in the decorator
> instead: `@AuditTrail({ getModifiedBy: () => cls.get('userId') ?? null })`.
> Use the resolver only when no interceptor/hook opens scopes (or outside HTTP).

### CLI / Cron

`modified_by` defaults to `null` (system record). Two ways in — both funnel into the same core scope:

**NestJS** — `@AuditContext` wraps the handler itself, no interceptor required:

```ts
import { AuditContext } from 'mongoose-history-audit/nest';

@AuditContext({ source: () => process.env.HISTORY_SOURCE ?? 'cron' })
@Command({ command: 'rewards:archive' })
async archive() { ... } // modified_by: null (system record)
```

**Fastify app / vanilla Node worker** — call the core scope directly from the scheduled task:

```ts
import { runWithAuditContext } from 'mongoose-history-audit';

await runWithAuditContext({ enabled: true, source: 'cron' }, () => archiveRewards());
// → history: modified_by: null (system record), source: 'cron'
```

**Reconciliation jobs — `modified_by` from database data.** Load the row first, then open the scope with its owner: the inner scope wins for every write inside it, and after it exits you are back to the system record:

```ts
const job = await Job.findOne({ type: 'guarantee-emails', status: 'pending' });

await runWithAuditContext(
    { enabled: true, modifiedBy: job.created_by, source: 'cron' }, // ← from DB
    () => dispatchGuaranteedEmails(job), // history: modified_by = job.created_by
);
```

`modifiedBy` must be an `ObjectId` / id string / `null` — a **function is not a lazy resolver**: it fails `ObjectId.isValid` and is silently recorded as `null`.

## Custom transports (gRPC / Kafka / RabbitMQ / GraphQL / WS)

The same interceptor covers every Nest transport — it reads `context.getType()`
and builds the audit context per type:

| Transport                    | `source` default | `modifiedBy` default                                     |
| ---------------------------- | ---------------- | -------------------------------------------------------- |
| `http`                       | `http`           | `request.user._id ?? request.user.id ?? null`            |
| `graphql`                    | `graphql`        | same, from the Apollo `{ req }` context (resolver arg 3) |
| `rpc` (gRPC, NATS, Kafka, …) | `rpc`            | `null` — system record                                   |
| `ws`                         | `ws`             | `null` — system record                                   |

Auth extraction is application policy, so outside HTTP the default is an honest
`null` and the option does the work — `getModifiedBy` receives the whole
`ExecutionContext`:

```ts
// gRPC — read a metadata header (Metadata.get() returns string[])
@GrpcMethod('AccountService', 'CreateAccount')
@AuditTrail({ getModifiedBy: ctx => ctx.switchToRpc().getContext()?.get('authorization')?.[0] ?? null })
handle(request) { ... }

// WebSocket — read the message or handshake
@SubscribeMessage('update')
@AuditTrail({ getModifiedBy: ctx => ctx.switchToWs().getData()?.user_id ?? null })
update() { ... }

// GraphQL — { req } comes from the Apollo context
@Mutation(() => Post)
@AuditTrail({ getModifiedBy: ctx => ctx.getArgs()[2]?.req?.user?.id ?? null })
createPost() { ... }
```

Notes: guards run before interceptors, so `request.user` set by an auth guard is
already visible for HTTP; the option may sit on the **class** (Reflector falls
back from method to controller) and `source` must be registered when it is not
built in — see [Extending sources](#extending-sources).

### Kafka / RabbitMQ consumers

`kafka` and `rabbitmq` are built-in sources. Every Nest microservice transport
reports `context.getType() === 'rpc'`, so a `@MessagePattern` handler reads the
id from the message — the payload (`getData()`) or the headers (`getContext()`
is the transport's `KafkaContext` / `RmqContext`):

```ts
import { Ctx, MessagePattern, Payload } from '@nestjs/microservices';
import { KafkaContext, RmqContext } from '@nestjs/microservices';
import { AuditTrail } from 'mongoose-history-audit/nest';

// Kafka — headers live on the raw message
@MessagePattern('orders.created')
@AuditTrail({
    source: 'kafka',
    getModifiedBy: ctx => ctx.switchToRpc().getContext().getMessage()?.headers?.['x-user-id'] ?? null,
})
handleOrder(@Payload() order: Order, @Ctx() ctx: KafkaContext) {
    ...
}

// RabbitMQ — headers live under properties
@MessagePattern('orders.created')
@AuditTrail({
    source: 'rabbitmq',
    getModifiedBy: ctx => ctx.switchToRpc().getContext().getMessage()?.properties?.headers?.['x-user-id'] ?? null,
})
handleOrder(@Payload() order: Order, @Ctx() ctx: RmqContext) {
    ...
}

// id in the message body — getData() is the payload
@AuditTrail({ source: 'kafka', getModifiedBy: ctx => ctx.switchToRpc().getData()?.user_id ?? null })
handleBodyOrder() { ... }
```

An **async** extractor is awaited before the handler runs
(`getModifiedBy: async ctx => …`). The resolved value must be an `ObjectId` / id
string — anything else is recorded as `modified_by: null`.

**Consumer outside Nest** (kafka.js / amqplib) — open the core scope around the
handler instead; no interceptor involved:

```ts
import { runWithAuditContext } from 'mongoose-history-audit';

kafka.on('message', message =>
    runWithAuditContext({ enabled: true, modifiedBy: message.headers['x-user-id'], source: 'kafka' }, () => handleMessage(message)),
);
// → history: modified_by = <header id>, source: 'kafka'
```

### Reusable preset decorator

To avoid repeating the extraction boilerplate on every route, bake it once —
the factory self-registers the `source` it contains:

```ts
import { GrpcMethod } from '@nestjs/microservices';
import { createAuditTrailDecorator } from 'mongoose-history-audit/nest';

// one preset per channel: baked source + auth extraction from gRPC metadata
const GrpcFrontAuditTrail = createAuditTrailDecorator({
    source: 'grpc-front',
    getModifiedBy: ctx => ctx.switchToRpc().getContext()?.get('authorization')?.[0] ?? null,
});

class AccountGrpcService {
    @GrpcMethod('AccountService', 'CreateAccount')
    @GrpcFrontAuditTrail()
    handle(request: CreateAccountRequest) { ... }

    // per-call options still override the baked defaults (shallow merge)
    @GrpcMethod('AccountService', 'CreateAccountAdmin')
    @GrpcFrontAuditTrail({ source: 'admin' })
    other(request: CreateAccountRequest) { ... }
}
```

### Subclassing — add or change a transport

`protected createAuditContext()` is the single extension seam. Always fall
through to `super` for the transports you don't handle:

```ts
import { AuditTrailInterceptor as NestAuditTrailInterceptor, AuditTrailOptions } from 'mongoose-history-audit/nest';

@Injectable()
class AuditTrailInterceptor extends NestAuditTrailInterceptor {
    protected createAuditContext(context: ExecutionContext, options?: AuditTrailOptions) {
        if (context.getType() === 'rpc') {
            return { enabled: true, modifiedBy: 'my-extraction', source: 'grpc' };
        }
        return super.createAuditContext(context, options);
    }
}
// main.ts — subclasses resolve exactly like the base:
app.useGlobalInterceptors(app.get(AuditTrailInterceptor));
```

The anti-leak logic in `intercept()` (disabled context for undecorated
handlers, ALS scoping) is intentionally **not** overridable.

## Public API

### `mongoose-history-audit` (core)

| Export                           | Description                                                          |
| -------------------------------- | -------------------------------------------------------------------- |
| `auditTrailPlugin`               | The Mongoose plugin — `schema.plugin(auditTrailPlugin, options)`     |
| `runWithAuditContext(ctx, fn)`   | Runs `fn` inside an audit scope; the primary way to set `modifiedBy` |
| `setAuditContextResolver(fn)`    | Registers an app-wide context fallback (e.g. CLS-backed)             |
| `getAuditContext()`              | Current context (scoped → resolver → `undefined`)                    |
| `registerAuditSources(...names)` | Registers custom channels; any other use **throws**                  |
| `AuditError`                     | Error thrown for library misuse (catch via `instanceof AuditError`)  |

Types: `AuditContext`, `AuditContextResolver`, `AuditSource`, `AuditRecord`, `AuditAction`, `AuditChange`, `AuditTrailPluginOptions`, `AuditLogger`, `AuditMetadataContext`.

### `mongoose-history-audit/nest`

| Export                                  | Description                                                                                         |
| --------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `@AuditTrail(options?)`                 | Method/class decorator — audits the handler on any transport (`getModifiedBy(ctx)`, `source`)       |
| `@AuditContext(options?)`               | Method decorator — manual context for CLI/cron (default `source: 'cli'`)                            |
| `createAuditContextDecorator(defaults)` | Factory for named preset `@AuditContext` decorators (baked string `source` self-registers)          |
| `createAuditTrailDecorator(defaults)`   | Factory for named preset `@AuditTrail` decorators (baked string `source` self-registers)            |
| `AuditTrailInterceptor`                 | Global interceptor — **required** for `@AuditTrail`; extend it via `protected createAuditContext()` |

Types: `AuditContextOptions`, `AuditTrailOptions`.

### `mongoose-history-audit/fastify`

| Export                             | Description                                                             |
| ---------------------------------- | ----------------------------------------------------------------------- |
| `createAuditContextHook(options?)` | `onRequest` hook that activates the audit context for the whole request |

Types: `AuditContextHookOptions`.

## Record format

History collection fields are **snake_case**:

```json
{
    "collection_name": "users",
    "model_name": "User",
    "document_id": ObjectId("..."),
    "action": "updated",
    "method": "findOneAndUpdate",
    "changes": {
        "email": { "old": "a@x.com", "new": "b@x.com" }
    },
    "modified_by": ObjectId("..."),
    "source": "http",
    "created_at": ISODate("...")
}
```

| Field              | Type                                  | Description                                                |
| ------------------ | ------------------------------------- | ---------------------------------------------------------- |
| `collection_name`  | `string`                              | Source collection where the change happened                |
| `model_name`       | `string`                              | Mongoose model name                                        |
| `document_id`      | `ObjectId`                            | Id of the affected document                                |
| `action`           | `'created' \| 'updated' \| 'deleted'` | Type of change                                             |
| `method`           | `string`                              | Mongoose method that produced it (`save`, `updateMany`, …) |
| `changes`          | `object`                              | Field-level diff: `{ field: { old, new } }`                |
| `old_document`     | `object?`                             | Pre-image snapshot — only when `diffOnly: false`           |
| `current_document` | `object?`                             | Post-image snapshot — only when `diffOnly: false`          |
| `modified_by`      | `ObjectId \| null`                    | Who changed it; `null` = system record (cron/CLI)          |
| `source`           | `string`                              | Channel that produced the change (`http`, `cron`, …)       |
| `metadata`         | `object?`                             | Extra fields from the `metadata` option                    |
| `created_at`       | `Date`                                | When the history record was written                        |

- Values keep their **original BSON types** (`Date`, `ObjectId`) — no stringification
- Subdocument arrays with `_id` shrink to only the elements that changed (added → `old: []`, removed → `new: []`, modified → one version per side; a pure reorder falls back to the full array on both sides, since order is part of the value)
- `diffOnly: false` (option) additionally stores `old_document` / `current_document` snapshots

### Omit rules

By default `__v`, root `_id`, and `created_at`/`updated_at`/`createdAt`/`updatedAt` are excluded from `changes`. Extend via `omitPaths`:

`omitPaths` also strips the same fields from the `old_document` / `current_document` snapshots (`diffOnly: false`), so a field you omit (e.g. a secret) is not stored anywhere in the history record.

| Rule       | Meaning                   | Example         |
| ---------- | ------------------------- | --------------- |
| plain name | prune key at any depth    | `secret`        |
| dot path   | prune subtree exactly     | `sub.secret`    |
| wildcard   | one path segment          | `list.*.secret` |
| `^` anchor | key only at document root | `^_id`          |

## Extending sources

The source is a plain open string. Built-ins (`http`, `cron`, `cli`, `rabbitmq`, `kafka`, `rpc`, `ws`, `graphql`) are pre-registered; a custom channel must be registered at startup or any use **throws** — except when it is baked into a preset factory (see below), which registers it for you:

```ts
import { registerAuditSources } from 'mongoose-history-audit';

registerAuditSources('nats', 'grpc'); // once, at application startup (direct API use)

await runWithAuditContext(
    { enabled: true, modifiedBy, source: 'nats' }, // ok — registered
    fn,
);

await runWithAuditContext(
    { enabled: true, modifiedBy, source: 'kafka2' }, // throws: Unknown audit source "kafka2"...
    fn,
);
```

### Named presets

Bake the channel (and extraction) once per stack, then reuse it.

**NestJS** — decorator factories; both self-register the string `source` they bake in.

**`createAuditContextDecorator`** — a manual context for handlers the interceptor does not cover (cron/CLI-style):

```ts
import { createAuditContextDecorator } from 'mongoose-history-audit/nest';

const KafkaAuditContext = createAuditContextDecorator({ source: 'kafka' });

@KafkaAuditContext({ modifiedBy }) // per-call options override baked-in defaults
async handle(msg) { ... }
```

**`createAuditTrailDecorator`** — a full `@AuditTrail` preset (baked channel + extraction):

```ts
import { GrpcMethod } from '@nestjs/microservices';
import { createAuditTrailDecorator } from 'mongoose-history-audit/nest';

const GrpcFrontAuditTrail = createAuditTrailDecorator({
    source: 'grpc-front',
    getModifiedBy: ctx => ctx.switchToRpc().getContext()?.get('authorization')?.[0] ?? null,
});

class AccountGrpcService {
    @GrpcMethod('AccountService', 'CreateAccount')
    @GrpcFrontAuditTrail()
    handle(request: CreateAccountRequest) { ... }
}
```

**Fastify / vanilla JS** — no decorators here; bake the hook options and a small scope wrapper instead:

```ts
import { createAuditContextHook } from 'mongoose-history-audit/fastify';
import { runWithAuditContext } from 'mongoose-history-audit';

// HTTP — extraction + channel baked once for the whole app, no per-route code
fastify.addHook('onRequest', createAuditContextHook({ source: 'http', getModifiedBy: req => req.accountId }));

// consumers / cron / background jobs — bake the scope into a wrapper:
// pass the id per call, or omit it for a system record
const audited = (fn, modifiedBy = null) => runWithAuditContext({ enabled: true, source: 'kafka', modifiedBy }, fn);

audited(() => handleMessage(message), message.headers['x-user-id']); // → modified_by = header id
audited(() => archiveRewards()); // → modified_by: null, source: 'kafka'
```

Self-registration is a **Nest factory** feature: a string `source` written into
factory defaults or a per-call override registers itself — no
`registerAuditSources()` call needed. The Fastify hook and the vanilla wrapper
validate at use time, so a custom name must be registered first (built-ins like
`kafka` / `http` need nothing). Thunk sources (`() => process.env.HISTORY_SOURCE`)
resolve at runtime and must be registered normally.

## Transactions

When the operation runs with a session (query/document options, `bulkWrite` options, or `connection.transaction()` with `transactionAsyncLocalStorage`), the plugin joins it: snapshots, re-reads and the history insert run in the same transaction.

- **`connection.transaction()` needs `mongoose.set('transactionAsyncLocalStorage', true)`** (or an explicit `session`) — without it the plugin sees no session and writes history outside the transaction, so it is **not** atomic. This is a mongoose opt-in, not a plugin default.
- History failure **inside an active transaction** → rethrown, caller's transaction aborts (data + history commit together or not at all)
- A pre-hook snapshot (read) failure inside an active transaction also aborts it — no pre-image means no trustworthy record, so completeness wins over the data write
- Without a transaction → logged and swallowed (the data change already applied)
- Enable automatic session pickup: `mongoose.set('transactionAsyncLocalStorage', true)`

## Options

```ts
schema.plugin(auditTrailPlugin, {
    historyCollectionName: 'my_history', // required
    diffOnly: true, // default: store only `changes`
    omitPaths: ['internal_field'], // extra omit rules
    maxSnapshotDocuments: 5000, // updateMany/deleteMany safety cap
    metadata: { ip: ({ current_document }) => current_document?.ip },
    logger: console, // { error, warn? } — defaults to stderr
});
```

## Supported operations

`save`, `findOneAndUpdate`, `findOneAndReplace`, `updateOne`, `updateMany`, `deleteOne`, `deleteMany`, `findOneAndDelete`, `insertMany`, and a wrapper around `Model.bulkWrite`.

**Not tracked:** direct driver writes (`collection.insertOne`), aggregations with `$out`/`$merge`.

## TypeScript 7

Built and tested with TypeScript 7.0 (`tsc`). The repo runs ts-jest / typescript-eslint against the TS 6 API side-by-side, per the [official TS 7 transition guide](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/).

## Development

```bash
make install         # npm ci
# jest --coverage: 183 tests (unit + mongodb-memory-server integration + golden outputs), 90% statements threshold
make test
make lint            # eslint, zero warnings
make typecheck       # tsc 7.0
make build           # dist/
make badge           # regenerate coverage badge SVG (runs make test first)
make golden.update   # bless test/golden/expected/*.json after an intentional behavior change
```

## License

MIT
