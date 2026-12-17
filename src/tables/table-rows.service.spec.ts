import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { TableRowsService } from './table-rows.service';
import { TableWriteBatchService } from './table-write-batch.service';
import { fetchQueuedRowsCapped, fetchRowsByIds, fetchRowsByGroupIds } from './write-sweep-query.util';
import { SiiResultProcessor } from '../callbacks/sii-result.processor';
import { TableRow } from './entities/table-row.entity';
import { TableColumnDef, TableTemplate } from './entities/table-template.entity';
import { TableTemplatesService } from './table-templates.service';
import { DatasetQuery } from '../datasets/dataset.types';
import type { ResolvedSourceConnection } from '../connections/source-connections.service';

/** Reads a `sendMock` call's `{customerId, payload}` body — `payload` is ALWAYS an array now. */
function payloadRows(call: unknown[]): { id: string }[] {
  return (call[2] as { payload: { id: string }[] }).payload;
}

/**
 * Integration spec for TableRowsService against a real Postgres/TimescaleDB
 * instance (the JSONB filter/sort/upsert semantics this service relies on —
 * ILIKE, ::numeric/::boolean casts, tsvector search, partial-index ON
 * CONFLICT — can't be faithfully re-derived by an in-memory fake without
 * re-implementing Postgres itself).
 *
 * PREREQUISITE: the dev Timescale container must be up AND migrated before
 * running this spec: `docker compose -f docker-compose.dev.yml up -d` then
 * `npm run migration:run` (see .env for the connection details this test
 * reuses). Connects with `synchronize: false` and reuses the real migrated
 * schema — `synchronize: true` against an already-migrated DB trips over
 * TypeORM's generated-column metadata handling (`typeorm_metadata` table),
 * and the hypertable/compression DDL isn't something synchronize can express
 * anyway. The `idField` upsert arbiter index (normally managed by
 * TableIndexManagerService for real templates) is created by hand below
 * since these tests build TableTemplate objects in-memory without ever going
 * through TableTemplatesService.
 */

const DB_HOST = process.env.DB_HOST ?? 'localhost';
const DB_PORT = Number(process.env.DB_PORT ?? 5434);
const DB_USER = process.env.DB_USER ?? 'yalia';
const DB_PASSWORD = process.env.DB_PASSWORD ?? 'yalia';
const DB_NAME = process.env.DB_NAME ?? 'yalia_sii';

let dataSource: DataSource;

beforeAll(async () => {
  dataSource = new DataSource({
    type: 'postgres',
    host: DB_HOST,
    port: DB_PORT,
    username: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
    entities: [TableRow],
    synchronize: false,
  });
  try {
    await dataSource.initialize();
    // Sanity check that migrations have actually run — a clearer failure than
    // whatever error the first real query below would produce otherwise.
    await dataSource.query('SELECT 1 FROM table_rows LIMIT 0');
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new Error(
      `No se pudo conectar/usar Postgres/TimescaleDB de desarrollo en ${DB_HOST}:${DB_PORT}. ` +
        `Levantar el contenedor y migrar primero: docker compose -f docker-compose.dev.yml up -d && npm run migration:run\n` +
        `Causa original: ${cause}`,
    );
  }

  // Arbiter index for the idField upsert path — normally created reactively by
  // TableIndexManagerService when a template with idField='id' is saved.
  // Every template in this spec uses key='orders'.
  await dataSource.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS ix_test_orders_id
      ON table_rows (connection_id, (data ->> 'id'))
      WHERE table_key = 'orders'
  `);
});

afterAll(async () => {
  if (dataSource?.isInitialized) {
    await dataSource.query('DROP INDEX IF EXISTS ix_test_orders_id');
    await dataSource.destroy();
  }
});

beforeEach(async () => {
  await dataSource.query('TRUNCATE table_rows');
});

function makeTemplate(over: Partial<TableTemplate>): TableTemplate {
  return {
    key: 'orders',
    label: 'Orders',
    idField: '',
    columns: [
      { key: 'id', label: 'ID', type: 'string', filterable: true, sortable: true },
      { key: 'status', label: 'Status', type: 'string', filterable: true, sortable: false },
      { key: 'total', label: 'Total', type: 'number', filterable: true, sortable: true },
    ],
    ...over,
  } as TableTemplate;
}

function query(over: Partial<DatasetQuery>): DatasetQuery {
  return { page: 1, pageSize: 50, ...over };
}

async function firstRowId(tableKey: string): Promise<string> {
  const rows: { id: string }[] = await dataSource.query(
    `SELECT id FROM table_rows WHERE table_key = $1 ORDER BY created_at LIMIT 1`,
    [tableKey],
  );
  return rows[0].id;
}

async function allRows(tableKey: string): Promise<{ id: string; data: Record<string, unknown> }[]> {
  return dataSource.query(`SELECT id, data FROM table_rows WHERE table_key = $1 ORDER BY created_at`, [tableKey]);
}

interface SubmissionRow {
  id: string;
  submission_status: string | null;
  batch_id: string | null;
  write_status: 'sent' | 'error' | null;
  write_error: string | null;
}

async function submissionState(tableKey: string): Promise<SubmissionRow[]> {
  return dataSource.query(
    `SELECT id, submission_status, batch_id, write_status, write_error FROM table_rows WHERE table_key = $1 ORDER BY created_at`,
    [tableKey],
  );
}

async function submissionStatusForDataId(tableKey: string, dataId: string): Promise<string | null> {
  const [row]: { submission_status: string | null }[] = await dataSource.query(
    `SELECT submission_status FROM table_rows WHERE table_key = $1 AND (data ->> 'id') = $2`,
    [tableKey, dataId],
  );
  return row?.submission_status ?? null;
}

async function rowIdForDataId(tableKey: string, dataId: string): Promise<string> {
  const [row]: { id: string }[] = await dataSource.query(
    `SELECT id FROM table_rows WHERE table_key = $1 AND (data ->> 'id') = $2`,
    [tableKey, dataId],
  );
  return row.id;
}

describe('TableRowsService — per-connection navigation symmetry', () => {
  let service: TableRowsService;

  beforeEach(() => {
    service = new TableRowsService(dataSource, {} as never, {} as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
  });

  it('scopes rows to the connectionId on ingest and returns them only for that connection', async () => {
    const tpl = makeTemplate({ idField: 'id' });

    await service.ingest(tpl, [{ id: 'A1', status: 'paid' }], 'conn-A', 'trace-1');
    await service.ingest(tpl, [{ id: 'B1', status: 'paid' }], 'conn-B', 'trace-2');

    const fromA = await service.query(tpl, query({ connectionId: 'conn-A' }));
    expect(fromA.total).toBe(1);
    expect(fromA.rows[0].id).toBe('A1');

    const fromB = await service.query(tpl, query({ connectionId: 'conn-B' }));
    expect(fromB.total).toBe(1);
    expect(fromB.rows[0].id).toBe('B1');

    const fromC = await service.query(tpl, query({ connectionId: 'conn-C' }));
    expect(fromC.total).toBe(0);
  });

  it('upserts by idField scoped to the connection (no cross-connection collision)', async () => {
    const tpl = makeTemplate({ idField: 'id' });

    await service.ingest(tpl, [{ id: 'X', status: 'pending' }], 'conn-A', 't1');
    await service.ingest(tpl, [{ id: 'X', status: 'paid' }], 'conn-A', 't2');
    await service.ingest(tpl, [{ id: 'X', status: 'shipped' }], 'conn-B', 't3');

    const a = await service.query(tpl, query({ connectionId: 'conn-A' }));
    expect(a.total).toBe(1);
    expect(a.rows[0].status).toBe('paid');

    const b = await service.query(tpl, query({ connectionId: 'conn-B' }));
    expect(b.total).toBe(1);
    expect(b.rows[0].status).toBe('shipped');
  });

  it('exposes write/submission fields in the listing, not just in a single-row update response', async () => {
    const tpl = makeTemplate({ idField: 'id' });
    await service.ingest(tpl, [{ id: 'A1', status: 'draft' }], '', 't1');
    const rowId = await firstRowId('orders');
    await dataSource.query(
      `UPDATE table_rows SET write_status='sent', write_error=NULL, last_written_at=now(), external_ref='ext-1', submission_status='pending', sii_response='{"state":"PENDING"}'::jsonb WHERE id = $1`,
      [rowId],
    );

    const res = await service.query(tpl, query({}));

    expect(res.rows[0]).toMatchObject({
      _writeStatus: 'sent',
      _externalRef: 'ext-1',
      _submissionStatus: 'pending',
      _siiResponse: { state: 'PENDING' },
    });
    expect(res.rows[0]._lastWrittenAt).toBeInstanceOf(Date);
  });
});

describe('TableRowsService — recencyField ("newest wins" dedup)', () => {
  let service: TableRowsService;

  beforeEach(() => {
    service = new TableRowsService(dataSource, {} as never, {} as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
  });

  it('keeps the row with the greater recency value across separate ingest calls, regardless of call order', async () => {
    const tpl = makeTemplate({ idField: 'id', recencyField: 'sourceModifyAt' });

    await service.ingest(tpl, [{ id: 'X', status: 'v2', sourceModifyAt: 200 }], '', 't1');
    const stale = await service.ingest(tpl, [{ id: 'X', status: 'v1-late-reprocess', sourceModifyAt: 100 }], '', 't2');

    expect(stale.skippedStale).toBe(1);
    const rows = await allRows('orders');
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({ status: 'v2', sourceModifyAt: 200 });

    const fresh = await service.ingest(tpl, [{ id: 'X', status: 'v3', sourceModifyAt: 300 }], '', 't3');
    expect(fresh.skippedStale).toBe(0);
    expect(fresh.upserted).toBe(1);
    const after = await allRows('orders');
    expect(after[0].data).toMatchObject({ status: 'v3', sourceModifyAt: 300 });
  });

  it('within a single call, keeps the highest-recency duplicate for the same id', async () => {
    const tpl = makeTemplate({ idField: 'id', recencyField: 'sourceModifyAt' });

    const res = await service.ingest(
      tpl,
      [
        { id: 'X', status: 'old', sourceModifyAt: 50 },
        { id: 'X', status: 'newest', sourceModifyAt: 300 },
        { id: 'X', status: 'middle', sourceModifyAt: 150 },
      ],
      '',
      't1',
    );

    expect(res.inserted).toBe(1);
    const rows = await allRows('orders');
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({ status: 'newest', sourceModifyAt: 300 });
  });

  it('without recencyField, falls back to last-occurrence-wins (historical behavior)', async () => {
    const tpl = makeTemplate({ idField: 'id' });

    await service.ingest(tpl, [{ id: 'X', status: 'v2' }], '', 't1');
    const res = await service.ingest(tpl, [{ id: 'X', status: 'v1-reprocess' }], '', 't2');

    expect(res.skippedStale).toBe(0);
    const rows = await allRows('orders');
    expect(rows[0].data).toMatchObject({ status: 'v1-reprocess' });
  });
});

describe('TableRowsService — ingest never touches a row already accepted by SII ("correcto")', () => {
  let service: TableRowsService;

  beforeEach(() => {
    service = new TableRowsService(dataSource, {} as never, {} as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
  });

  it('leaves data and submission_status untouched on reload, regardless of recencyField', async () => {
    const tpl = makeTemplate({ idField: 'id', recencyField: 'sourceModifyAt' });

    await service.ingest(tpl, [{ id: 'X', status: 'v1', sourceModifyAt: 100 }], '', 't1');
    const [{ id: rowId }] = await allRows('orders');
    await dataSource.query(`UPDATE table_rows SET submission_status = 'correcto' WHERE id = $1`, [rowId]);

    const res = await service.ingest(tpl, [{ id: 'X', status: 'v2-reload', sourceModifyAt: 300 }], '', 't2');

    const rows = await allRows('orders');
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({ status: 'v1', sourceModifyAt: 100 }); // untouched despite a newer incoming recency
    const [state] = await submissionState('orders');
    expect(state.submission_status).toBe('correcto'); // not reset to 'queued'
    expect(res.inserted).toBe(0);
    expect(res.upserted).toBe(0);
  });
});

describe('TableRowsService — reload never re-queues a row already presented ("pending")', () => {
  it('keeps a pending row pending (and its batch) when the same file is ingested again', async () => {
    const service = new TableRowsService(dataSource, {} as never, {} as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
    const tpl = makeTemplate({ idField: 'id', write: { scheduled: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] } });

    await service.ingest(tpl, [{ id: 'P1' }, { id: 'Q1' }], 'conn-1', 't1');
    const p1 = await rowIdForDataId('orders', 'P1');
    await dataSource.query(`UPDATE table_rows SET submission_status = 'pending', batch_id = 'B-1' WHERE id = $1`, [p1]);

    await service.ingest(tpl, [{ id: 'P1' }, { id: 'Q1' }], 'conn-1', 't2');

    const [state] = await dataSource.query(`SELECT submission_status, batch_id FROM table_rows WHERE id = $1`, [p1]);
    expect(state).toEqual({ submission_status: 'pending', batch_id: 'B-1' });
    expect(await submissionStatusForDataId('orders', 'Q1')).toBe('queued');
  });

  it('re-queues it when the reload brings changed data, so the new version gets presented', async () => {
    const service = new TableRowsService(dataSource, {} as never, {} as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
    const tpl = makeTemplate({ idField: 'id', write: { scheduled: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] } });

    await service.ingest(tpl, [{ id: 'P1', total: 10 }], 'conn-1', 't1');
    const p1 = await rowIdForDataId('orders', 'P1');
    await dataSource.query(`UPDATE table_rows SET submission_status = 'pending', batch_id = 'B-1' WHERE id = $1`, [p1]);

    await service.ingest(tpl, [{ id: 'P1', total: 12 }], 'conn-1', 't2');

    const [state] = await dataSource.query(`SELECT submission_status, batch_id, data FROM table_rows WHERE id = $1`, [p1]);
    expect(state).toEqual({ submission_status: 'queued', batch_id: null, data: { id: 'P1', total: 12 } });
  });
});

describe('TableRowsService — getStats (reconciliation)', () => {
  let service: TableRowsService;

  beforeEach(() => {
    service = new TableRowsService(dataSource, {} as never, {} as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
  });

  it('reports rowCount, distinctIds and missingRecency scoped to the template (and optionally the connection)', async () => {
    const tpl = makeTemplate({ idField: 'id', recencyField: 'sourceModifyAt' });
    await service.ingest(tpl, [{ id: 'A', sourceModifyAt: 1 }], 'conn-A', 't1');
    await service.ingest(tpl, [{ id: 'B' }], 'conn-A', 't2'); // no recency stamp
    await service.ingest(tpl, [{ id: 'C', sourceModifyAt: 2 }], 'conn-B', 't3');

    const all = await service.getStats(tpl);
    expect(all.rowCount).toBe(3);
    expect(all.distinctIds).toBe(3);
    expect(all.missingRecency).toBe(1);

    const scoped = await service.getStats(tpl, 'conn-A');
    expect(scoped.rowCount).toBe(2);
    expect(scoped.missingRecency).toBe(1);
  });

  it('returns null distinctIds/missingRecency when idField/recencyField are unset', async () => {
    const tpl = makeTemplate({ idField: '' });
    await service.ingest(tpl, [{ status: 'x' }], '', 't1');

    const stats = await service.getStats(tpl);
    expect(stats.rowCount).toBe(1);
    expect(stats.distinctIds).toBeNull();
    expect(stats.missingRecency).toBeNull();
  });
});

describe('TableRowsService — resetDeleteBaseline (re-baseline uncontrolled counter)', () => {
  let service: TableRowsService;

  beforeEach(() => {
    service = new TableRowsService(dataSource, {} as never, {} as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
  });

  // Se afirma solo sobre el retorno del propio reset y sobre el crecimiento del
  // ledger: `pg_stat_user_tables.n_tup_del` lo actualiza el colector de stats de
  // Postgres de forma asíncrona, así que re-leerlo tras el reset sería flaky. Estas
  // invariantes se cumplen sea cual sea el valor absoluto de n_tup_del.
  it('leaves uncontrolledDeletes at 0 and records the reconciled gap as a baseline ledger row (append-only)', async () => {
    const [before]: { n: number }[] = await dataSource.query(`SELECT COALESCE(SUM(affected), 0)::int AS n FROM table_delete_events`);

    const res = await service.resetDeleteBaseline();

    // Tras el reset, Σ(affected) cubre el contador físico → "uncontrolled" es 0.
    expect(res.uncontrolledDeletes).toBe(0);
    expect(res.voluntaryDeletes).toBe(Math.max(res.deletedSinceLoad, before.n));
    expect(res.rebaselinedBy).toBeGreaterThanOrEqual(0);

    // El ledger creció exactamente en `rebaselinedBy` (0 si ya estaba conciliado).
    const [after]: { n: number }[] = await dataSource.query(`SELECT COALESCE(SUM(affected), 0)::int AS n FROM table_delete_events`);
    expect(after.n - before.n).toBe(res.rebaselinedBy);

    // Un segundo reset sigue dejando el contador conciliado (0). No se afirma
    // rebaselinedBy===0 porque el colector de stats podría avanzar n_tup_del entre
    // ambas llamadas; uncontrolledDeletes===0 sí se cumple por construcción siempre.
    const again = await service.resetDeleteBaseline();
    expect(again.uncontrolledDeletes).toBe(0);
  });
});

describe('TableRowsService — query honors only declared filterable/sortable columns', () => {
  let service: TableRowsService;
  const tpl = makeTemplate({
    columns: [
      { key: 'id', label: 'ID', type: 'string', filterable: true, sortable: true },
      { key: 'status', label: 'Status', type: 'string', filterable: false, sortable: false },
      { key: 'total', label: 'Total', type: 'number', filterable: true, sortable: true },
    ],
  });

  beforeEach(async () => {
    service = new TableRowsService(dataSource, {} as never, {} as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
    await service.ingest(tpl, [{ id: 'A', status: 'paid', total: 30 }], '', 't');
    await service.ingest(tpl, [{ id: 'B', status: 'open', total: 10 }], '', 't');
    await service.ingest(tpl, [{ id: 'C', status: 'paid', total: 20 }], '', 't');
  });

  it('applies a filter on a filterable string column (substring, case-insensitive)', async () => {
    const res = await service.query(tpl, query({ filters: { id: 'a' } }));
    expect(res.rows.map((r) => r.id)).toEqual(['A']);
  });

  it('sorts by a sortable column ascending', async () => {
    const asc = await service.query(tpl, query({ sort: { key: 'total', dir: 'asc' } }));
    expect(asc.rows.map((r) => r.total)).toEqual([10, 20, 30]);
  });

  it('ignores free-text search (search_vector removed — filter by column instead)', async () => {
    // `search` is now a no-op: the STORED tsvector column + GIN index were dropped
    // for storage (see DropTableRowsSearchVector). The query returns everything the
    // other filters allow, unaffected by `search`.
    const res = await service.query(tpl, query({ search: 'open' }));
    const all = await service.query(tpl, query({}));
    expect(res.total).toBe(all.total);
  });
});

describe('TableRowsService — date-range filter on a "date" column', () => {
  let service: TableRowsService;
  const tpl = makeTemplate({
    columns: [
      { key: 'id', label: 'ID', type: 'string', filterable: true, sortable: true },
      { key: 'issuedAt', label: 'Issued', type: 'date', filterable: true, sortable: true },
    ],
  });

  beforeEach(async () => {
    service = new TableRowsService(dataSource, {} as never, {} as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
    // Mixed precision on purpose — a bare date and a full ISO timestamp both
    // need to compare correctly against each other, which naive text
    // comparison can't guarantee across differing lengths/formats.
    await service.ingest(tpl, [{ id: 'A', issuedAt: '2026-01-05' }], '', 't');
    await service.ingest(tpl, [{ id: 'B', issuedAt: '2026-06-15T10:00:00.000Z' }], '', 't');
    await service.ingest(tpl, [{ id: 'C', issuedAt: '2026-12-20' }], '', 't');
    // Garbage that violates the declared "date" type — must not crash the query,
    // just never match a range filter.
    await service.ingest(tpl, [{ id: 'D', issuedAt: 'not-a-date' }], '', 't');
  });

  it('includes a row exactly at the "desde" bound (date-only value, date-only bound)', async () => {
    const res = await service.query(tpl, query({ filters: { issuedAt_from: '2026-01-05' } }));
    expect(res.rows.map((r) => r.id)).toEqual(expect.arrayContaining(['A', 'B', 'C']));
    expect(res.rows.map((r) => r.id)).not.toContain('D');
  });

  it('narrows to a chronological range spanning mixed date/datetime precision', async () => {
    const res = await service.query(tpl, query({ filters: { issuedAt_from: '2026-02-01', issuedAt_until: '2026-07-01' } }));
    expect(res.rows.map((r) => r.id)).toEqual(['B']);
  });

  it('excludes a row whose stored value is not a parseable date, without failing the query', async () => {
    const res = await service.query(tpl, query({ filters: { issuedAt_from: '2020-01-01' } }));
    expect(res.rows.map((r) => r.id)).toEqual(expect.arrayContaining(['A', 'B', 'C']));
    expect(res.rows.map((r) => r.id)).not.toContain('D');
  });

  it('handles epoch milliseconds (pure-numeric values) in range filters', async () => {
    const tplNumeric = makeTemplate({
      columns: [
        { key: 'id', label: 'ID', type: 'string', filterable: true, sortable: true },
        { key: 'createdMs', label: 'Created (ms)', type: 'date', filterable: true, sortable: true },
      ],
    });
    // Ingest one row with ISO date, another with epoch milliseconds.
    const ms1 = new Date('2026-02-15').getTime(); // 1739635200000
    const ms2 = new Date('2026-06-10').getTime(); // 1754822400000
    await service.ingest(tplNumeric, [{ id: 'X', createdMs: ms1 }], '', 't');
    await service.ingest(tplNumeric, [{ id: 'Y', createdMs: '2026-12-25' }], '', 't');
    await service.ingest(tplNumeric, [{ id: 'Z', createdMs: ms2 }], '', 't');

    // Range filter: 2026-05-01 to 2026-07-01 should match only the epoch-ms row Z (June 10).
    const res = await service.query(tplNumeric, query({ filters: { createdMs_from: '2026-05-01', createdMs_until: '2026-07-01' } }));
    expect(res.rows.map((r) => r.id)).toEqual(['Z']);
  });
});

describe('TableRowsService — updateAndWrite (row edit + submission queuing)', () => {
  let service: TableRowsService;
  let sendMock: jest.Mock;
  let resolveByIdMock: jest.Mock;
  const conn: ResolvedSourceConnection = {
    id: 'conn-1',
    name: 'SII',
    clave: null,
    baseUrl: 'https://sii.test',
    authType: 'bearer',
    credentials: { token: 't' },
    defaultHeaders: {},
    active: true,
  };

  async function buildService(tpl: TableTemplate, seedRows: Record<string, unknown>[] = [], seedConnectionId = '') {
    resolveByIdMock = jest.fn().mockResolvedValue(conn);
    sendMock = jest.fn();
    const fakeConnections = { resolveById: resolveByIdMock };
    const fakeClient = { send: sendMock };
    service = new TableRowsService(dataSource, fakeConnections as never, fakeClient as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
    for (const data of seedRows) await service.ingest(tpl, [data], seedConnectionId, 't');
  }

  it('saves the edit locally even when no `write` is configured on the template', async () => {
    const tpl = makeTemplate({ idField: 'id', write: undefined });
    await buildService(tpl, [{ id: 'A1', status: 'draft' }]);
    const rowId = await firstRowId('orders');

    const result = await service.updateAndWrite(tpl, undefined, rowId, { id: 'A1', status: 'reviewed' });

    expect(result.row.status).toBe('reviewed');
    expect(result.external).toBeUndefined();
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('saves locally and marks the row revisado — never calling the external system inline nor sending on edit', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
    });
    await buildService(tpl, [{ id: 'A1', status: 'draft' }], 'conn-1');
    const rowId = await firstRowId('orders');

    const result = await service.updateAndWrite(tpl, 'conn-1', rowId, { id: 'A1', status: 'reviewed' });

    expect(result.row.status).toBe('reviewed');
    expect(result.external).toEqual({ attempted: true, status: 'revisado' });
    expect(sendMock).not.toHaveBeenCalled(); // editing never sends — waits for the cron or "Forzar envío"

    const [state] = await submissionState('orders');
    expect(state.submission_status).toBe('revisado');
    expect(state.batch_id).toBeNull();
  });

  it('clears a stale write_status/write_error from a prior send when a row is edited again', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
    });
    await buildService(tpl, [{ id: 'A1', status: 'draft' }], 'conn-1');
    const rowId = await firstRowId('orders');
    await dataSource.query(
      `UPDATE table_rows SET write_status = 'sent', write_error = NULL, last_written_at = now(), submission_status = 'pending' WHERE id = $1`,
      [rowId],
    );

    await service.updateAndWrite(tpl, 'conn-1', rowId, { id: 'A1', status: 'reviewed' });

    const [state] = await submissionState('orders');
    expect(state.submission_status).toBe('revisado');
    expect(state.write_status).toBeNull(); // stale 'sent' from before the edit must not linger
    expect(state.write_error).toBeNull();
  });

  it('leaves the edited row revisado for the cron / force-submit, never sending on edit (scheduled table)', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
    });
    await buildService(tpl, [{ id: 'A1', status: 'draft' }], 'conn-1');
    const rowId = await firstRowId('orders');

    const result = await service.updateAndWrite(tpl, 'conn-1', rowId, { id: 'A1', status: 'reviewed' });

    expect(result.external).toEqual({ attempted: true, status: 'revisado' });
    expect(sendMock).not.toHaveBeenCalled();
    const [state] = await submissionState('orders');
    expect(state.submission_status).toBe('revisado');
  });

  it('rejects an edit whose connection has no write.connections rule, without saving anything', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: false, editable: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
    });
    await buildService(tpl, [{ id: 'A1', status: 'draft' }], 'conn-B');
    const rowId = await firstRowId('orders');

    await expect(service.updateAndWrite(tpl, 'conn-B', rowId, { id: 'A1', status: 'reviewed' })).rejects.toThrow(
      /not allowed to write back/,
    );
    await expect(service.updateAndWrite(tpl, undefined, rowId, { id: 'A1', status: 'reviewed' })).rejects.toThrow(
      /not allowed to write back/,
    );

    const [state] = await submissionState('orders');
    expect(state.submission_status).toBe('queued'); // set by ingest itself, untouched by the rejected edit
    expect(state.write_status).toBeNull(); // never attempted
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('allows an edit from any connection when only a generic (connectionless) rule is configured', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: false, editable: true, connections: [{ method: 'POST', path: '/invoices' }] },
    });
    await buildService(tpl, [{ id: 'A1', status: 'draft' }], 'conn-Z');
    const rowId = await firstRowId('orders');

    const result = await service.updateAndWrite(tpl, 'conn-Z', rowId, { id: 'A1', status: 'reviewed' });

    expect(result.external).toEqual({ attempted: true, status: 'revisado' });
  });

  it('rejects an edit when the table has connections but is not editable', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: false, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
    });
    await buildService(tpl, [{ id: 'A1', status: 'draft' }], 'conn-1');
    const rowId = await firstRowId('orders');

    await expect(service.updateAndWrite(tpl, 'conn-1', rowId, { id: 'A1', status: 'reviewed' })).rejects.toThrow(/not editable/);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('rejects an edit of a row already accepted by SII ("correcto"), without touching data or status', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: false, editable: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
    });
    await buildService(tpl, [{ id: 'A1', status: 'draft' }], 'conn-1');
    const rowId = await firstRowId('orders');
    await dataSource.query(`UPDATE table_rows SET submission_status = 'correcto' WHERE id = $1`, [rowId]);

    await expect(service.updateAndWrite(tpl, 'conn-1', rowId, { id: 'A1', status: 'reviewed' })).rejects.toThrow(
      /already "correcto"/,
    );

    const [state] = await submissionState('orders');
    expect(state.submission_status).toBe('correcto');
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('throws NotFoundException for an unknown row id', async () => {
    const tpl = makeTemplate({ idField: 'id' });
    await buildService(tpl, []);
    const validButMissing = '00000000-0000-4000-8000-000000000000';
    await expect(service.updateAndWrite(tpl, undefined, validButMissing, {})).rejects.toThrow(/not found/);
  });

  it('throws BadRequestException for a malformed row id', async () => {
    const tpl = makeTemplate({ idField: 'id' });
    await buildService(tpl, []);
    await expect(service.updateAndWrite(tpl, undefined, 'not-a-uuid', {})).rejects.toThrow(/Invalid row id/);
  });
});

describe('TableRowsService — createRow (manual insert, queued)', () => {
  let service: TableRowsService;
  let sendMock: jest.Mock;
  const conn: ResolvedSourceConnection = {
    id: 'conn-1', name: 'SII', clave: null, baseUrl: 'https://sii.test',
    authType: 'bearer', credentials: { token: 't' }, defaultHeaders: {}, active: true,
  };

  beforeEach(() => {
    sendMock = jest.fn();
    service = new TableRowsService(
      dataSource,
      { resolveById: jest.fn().mockResolvedValue(conn) } as never,
      { send: sendMock } as never,
      { record: async () => ({}) } as never,
      { emit: async () => {} } as never,
    );
  });

  it('inserts the row queued and never sends inline (creation mirrors ingest)', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: true, creatable: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
    });

    const res = await service.createRow(tpl, 'conn-1', { id: 'NEW1', status: 'draft' });

    expect(res).toMatchObject({ ok: true, inserted: 1 });
    expect(sendMock).not.toHaveBeenCalled();
    const [state] = await submissionState('orders');
    expect(state.submission_status).toBe('queued');
    expect(await submissionStatusForDataId('orders', 'NEW1')).toBe('queued');
  });

  it('allows creation on a non-editable table when creatable is set independently', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: false, creatable: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
    });

    const res = await service.createRow(tpl, 'conn-1', { id: 'NEW2', status: 'draft' });

    expect(res).toMatchObject({ ok: true, inserted: 1 });
  });

  it('rejects when the table is not creatable, without inserting anything', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: true, creatable: false, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
    });
    await expect(service.createRow(tpl, 'conn-1', { id: 'X', status: 'draft' })).rejects.toThrow(/does not allow manual record creation/);
    expect(await service.query(tpl, query({ connectionId: 'conn-1' }))).toMatchObject({ total: 0 });
  });

  it('rejects when the connection has no write rule', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: true, creatable: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
    });
    await expect(service.createRow(tpl, 'conn-B', { id: 'X' })).rejects.toThrow(/not allowed to write back/);
  });
});

describe('TableRowsService — deleteRows external DELETE propagation (write.deleteEnabled)', () => {
  let service: TableRowsService;
  let sendMock: jest.Mock;
  const conn: ResolvedSourceConnection = {
    id: 'conn-1', name: 'SII', clave: null, baseUrl: 'https://sii.test',
    authType: 'bearer', credentials: { token: 't' }, defaultHeaders: {}, active: true,
  };

  function build() {
    sendMock = jest.fn().mockResolvedValue({ status: 204, data: null });
    service = new TableRowsService(
      dataSource,
      { resolveById: jest.fn().mockResolvedValue(conn) } as never,
      { send: sendMock } as never,
      { record: async () => ({}) } as never,
      { emit: async () => {} } as never,
    );
  }

  it('sends one DELETE per row with {id} substituted, then deletes locally', async () => {
    build();
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: true, deleteEnabled: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices', deletePath: '/invoices/{id}' }] },
    });
    await service.ingest(tpl, [{ id: 'A1', status: 'x' }], 'conn-1', 't');
    const rowId = await rowIdForDataId('orders', 'A1');

    const res = await service.deleteRows(tpl, { connectionId: 'conn-1', ids: [rowId] });

    expect(res.affected).toBe(1);
    expect(sendMock).toHaveBeenCalledWith(conn, { method: 'DELETE', path: '/invoices/A1', query: undefined });
    expect(await service.query(tpl, query({ connectionId: 'conn-1' }))).toMatchObject({ total: 0 });
  });

  it('deletes locally even when the external DELETE fails (best-effort)', async () => {
    build();
    sendMock.mockRejectedValue(new Error('boom'));
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: true, deleteEnabled: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices', deletePath: '/invoices/{id}' }] },
    });
    await service.ingest(tpl, [{ id: 'A1', status: 'x' }], 'conn-1', 't');
    const rowId = await rowIdForDataId('orders', 'A1');

    const res = await service.deleteRows(tpl, { connectionId: 'conn-1', ids: [rowId] });

    expect(res.affected).toBe(1);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(await service.query(tpl, query({ connectionId: 'conn-1' }))).toMatchObject({ total: 0 });
  });

  it('does not propagate a DELETE when deleteEnabled is off', async () => {
    build();
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
    });
    await service.ingest(tpl, [{ id: 'A1', status: 'x' }], 'conn-1', 't');
    const rowId = await rowIdForDataId('orders', 'A1');

    await service.deleteRows(tpl, { connectionId: 'conn-1', ids: [rowId] });

    expect(sendMock).not.toHaveBeenCalled();
  });
});

describe('TableRowsService — deleteRows group-block safety (write.batch.groupBy)', () => {
  let service: TableRowsService;

  beforeEach(() => {
    service = new TableRowsService(dataSource, {} as never, {} as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
  });

  it('deleting one id pulls in every sibling sharing the same group_id', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }], batch: { groupBy: ['status'] } },
    });
    await service.ingest(tpl, [
      { id: 'A1', status: 'grp-x' },
      { id: 'A2', status: 'grp-x' },
      { id: 'A3', status: 'grp-y' },
    ], 'conn-1', 'trace-1');
    const idOfA1 = await rowIdForDataId('orders', 'A1');

    const res = await service.deleteRows(tpl, { connectionId: 'conn-1', ids: [idOfA1] });

    // A1 + its group-y sibling A2 (same status → same group_id) go together; A3 (different group) survives.
    expect(res.affected).toBe(2);
    const remaining = await service.query(tpl, query({ connectionId: 'conn-1' }));
    expect(remaining.rows.map((r) => r.id)).toEqual(['A3']);
  });

  it('ungrouped tables (no batch.groupBy) delete exactly the given ids, unchanged behavior', async () => {
    const tpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, editable: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
    });
    await service.ingest(tpl, [
      { id: 'A1', status: 'x' },
      { id: 'A2', status: 'x' },
    ], 'conn-1', 'trace-1');
    const idOfA1 = await rowIdForDataId('orders', 'A1');

    const res = await service.deleteRows(tpl, { connectionId: 'conn-1', ids: [idOfA1] });

    expect(res.affected).toBe(1);
    const remaining = await service.query(tpl, query({ connectionId: 'conn-1' }));
    expect(remaining.rows.map((r) => r.id)).toEqual(['A2']);
  });
});

describe('TableRowsService — submitGroup (batch send core)', () => {
  let service: TableRowsService;
  let sendMock: jest.Mock;
  let resolveByIdMock: jest.Mock;
  const conn: ResolvedSourceConnection = {
    id: 'conn-1',
    name: 'SII',
    clave: null,
    baseUrl: 'https://sii.test',
    authType: 'bearer',
    credentials: { token: 't' },
    defaultHeaders: {},
    active: true,
  };
  const tpl = makeTemplate({
    idField: 'id',
    write: { scheduled: false, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }] },
  });

  async function buildService(seedRows: Record<string, unknown>[] = []) {
    resolveByIdMock = jest.fn().mockResolvedValue(conn);
    sendMock = jest.fn();
    const fakeConnections = { resolveById: resolveByIdMock };
    const fakeClient = { send: sendMock };
    service = new TableRowsService(dataSource, fakeConnections as never, fakeClient as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
    for (const data of seedRows) await service.ingest(tpl, [data], 'conn-1', 't');
  }

  it('does nothing and makes no HTTP call for an empty group', async () => {
    await buildService([]);
    const result = await service.submitGroup(tpl, []);
    expect(result).toBeNull();
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('falls back to the generic (connectionless) rule when no specific rule matches the connection', async () => {
    const genericTpl = makeTemplate({
      idField: 'id',
      write: { scheduled: false, connections: [{ method: 'PUT', path: '/generic' }] },
    });
    resolveByIdMock = jest.fn().mockResolvedValue(conn);
    sendMock = jest.fn().mockResolvedValue({ status: 202, data: {} });
    const fakeConnections = { resolveById: resolveByIdMock };
    const fakeClient = { send: sendMock };
    service = new TableRowsService(dataSource, fakeConnections as never, fakeClient as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
    await service.ingest(genericTpl, [{ id: 'A1', status: 'draft' }], 'conn-Z', 't');
    const rows = await allRows('orders');

    const result = await service.submitGroup(genericTpl, rows, { connectionId: 'conn-Z' });

    expect(result).toEqual({ batchId: expect.any(String), status: 'sent' });
    expect(resolveByIdMock).toHaveBeenCalledWith('conn-Z'); // resolves the row's own connection, not the ruleless rule
    expect(sendMock).toHaveBeenCalledWith(conn, { method: 'PUT', path: '/generic', query: undefined }, expect.anything());
  });

  it('prefers a specific rule over the generic one when both are configured', async () => {
    const mixedTpl = makeTemplate({
      idField: 'id',
      write: {
        scheduled: false,
        connections: [
          { method: 'PUT', path: '/generic' },
          { connectionId: 'conn-1', method: 'POST', path: '/invoices' },
        ],
      },
    });
    await buildService([{ id: 'A1', status: 'draft' }]);
    await service.ingest(mixedTpl, [{ id: 'A2', status: 'draft' }], 'conn-1', 't');
    const rows = (await allRows('orders')).filter((r) => r.data.id === 'A2');
    sendMock.mockResolvedValue({ status: 202, data: {} });

    await service.submitGroup(mixedTpl, rows, { connectionId: 'conn-1' });

    expect(sendMock).toHaveBeenCalledWith(conn, { method: 'POST', path: '/invoices', query: undefined }, expect.anything());
  });

  it('marks every row pending with a shared batch_id on a 2xx ack, sending {customerId, payload} with payload as an array for a multi-row group', async () => {
    await buildService([{ id: 'A1', status: 'draft' }, { id: 'B1', status: 'draft' }]);
    const rows = await allRows('orders');
    sendMock.mockResolvedValue({ status: 202, data: { received: true } });

    const result = await service.submitGroup(tpl, rows, { connectionId: 'conn-1' });

    expect(result).toEqual({ batchId: expect.any(String), status: 'sent' });
    expect(sendMock).toHaveBeenCalledWith(
      conn,
      { method: 'POST', path: '/invoices', query: undefined },
      {
        clientId: 'sii',
        payload: [
          { internal_ref: rows[0].id, ...rows[0].data },
          { internal_ref: rows[1].id, ...rows[1].data },
        ],
      },
    );

    const state = await submissionState('orders');
    expect(state).toHaveLength(2);
    for (const row of state) {
      expect(row.submission_status).toBe('pending');
      expect(row.write_status).toBe('sent');
      expect(row.batch_id).toBe(result!.batchId);
    }
  });

  it('sends payload as an array of 1 (not a bare object) for a single-row group', async () => {
    await buildService([{ id: 'A1', status: 'draft' }]);
    const rows = await allRows('orders');
    sendMock.mockResolvedValue({ status: 202, data: { received: true } });

    await service.submitGroup(tpl, rows, { connectionId: 'conn-1' });

    expect(sendMock).toHaveBeenCalledWith(
      conn,
      { method: 'POST', path: '/invoices', query: undefined },
      { clientId: 'sii', payload: [{ internal_ref: rows[0].id, ...rows[0].data }] },
    );
  });

  it('uses the connection explicit clave instead of deriving one from name, when set', async () => {
    const connWithClave = { ...conn, clave: 'acme-01' };
    resolveByIdMock = jest.fn().mockResolvedValue(connWithClave);
    sendMock = jest.fn().mockResolvedValue({ status: 202, data: {} });
    const fakeConnections = { resolveById: resolveByIdMock };
    const fakeClient = { send: sendMock };
    service = new TableRowsService(dataSource, fakeConnections as never, fakeClient as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
    await service.ingest(tpl, [{ id: 'A1', status: 'draft' }], 'conn-1', 't');
    const rows = await allRows('orders');

    await service.submitGroup(tpl, rows, { connectionId: 'conn-1' });

    expect(sendMock).toHaveBeenCalledWith(
      connWithClave,
      { method: 'POST', path: '/invoices', query: undefined },
      { clientId: 'acme-01', payload: [{ internal_ref: rows[0].id, ...rows[0].data }] },
    );
  });

  it('transforms snake_case keys to camelCase in the payload', async () => {
    await buildService([{ id: 'A1', vat_rate: '21%', amount_tax: '100.50', owner_name: 'Test Corp' }]);
    const rows = await allRows('orders');
    sendMock.mockResolvedValue({ status: 202, data: { received: true } });

    await service.submitGroup(tpl, rows, { connectionId: 'conn-1' });

    expect(sendMock).toHaveBeenCalledTimes(1);
    const call = sendMock.mock.calls[0];
    const sentPayload = call[2] as { clientId: string; payload: unknown[] };
    const sentRow = sentPayload.payload[0] as Record<string, unknown>;
    expect(sentRow.vatRate).toBe('21%');
    expect(sentRow.amountTax).toBe('100.50');
    expect(sentRow.ownerName).toBe('Test Corp');
    expect(sentRow.vat_rate).toBeUndefined();
    expect(sentRow.amount_tax).toBeUndefined();
    expect(sentRow.owner_name).toBeUndefined();
  });

  it('reverts every row to queued with write_status=error on a non-2xx ack', async () => {
    await buildService([{ id: 'A1', status: 'draft' }, { id: 'B1', status: 'draft' }]);
    const rows = await allRows('orders');
    sendMock.mockResolvedValue({ status: 500, data: { message: 'boom' } });

    const result = await service.submitGroup(tpl, rows, { connectionId: 'conn-1' });

    expect(result?.status).toBe('error');
    const state = await submissionState('orders');
    for (const row of state) {
      expect(row.submission_status).toBe('queued');
      expect(row.write_status).toBe('error');
      expect(row.write_error).toContain('500');
      expect(row.batch_id).toBe(result!.batchId);
    }
  });

  it('reverts every row to queued with write_status=error when the transport call throws', async () => {
    await buildService([{ id: 'A1', status: 'draft' }, { id: 'B1', status: 'draft' }]);
    const rows = await allRows('orders');
    sendMock.mockRejectedValue(new Error('ECONNREFUSED'));

    const result = await service.submitGroup(tpl, rows, { connectionId: 'conn-1' });

    expect(result?.status).toBe('error');
    const state = await submissionState('orders');
    for (const row of state) {
      expect(row.submission_status).toBe('queued');
      expect(row.write_error).toContain('ECONNREFUSED');
    }
  });

  it('throws when the template has no write config', async () => {
    const noWriteTpl = makeTemplate({ idField: 'id', write: undefined });
    await buildService([{ id: 'A1', status: 'draft' }]);
    const rows = await allRows('orders');
    await expect(service.submitGroup(noWriteTpl, rows)).rejects.toThrow(/no write config/);
  });

  it('routes through opts.connectionId, per the connection its rows were ingested under', async () => {
    const perConnTpl = makeTemplate({
      idField: 'id',
      write: { scheduled: false, connections: [{ connectionId: 'conn-B', method: 'POST', path: '/invoices' }] },
    });
    resolveByIdMock = jest.fn().mockResolvedValue(conn);
    sendMock = jest.fn().mockResolvedValue({ status: 202, data: {} });
    service = new TableRowsService(dataSource, { resolveById: resolveByIdMock } as never, { send: sendMock } as never, {
      record: async () => ({}),
    } as never, { emit: async () => {} } as never);
    await service.ingest(perConnTpl, [{ id: 'A1', status: 'draft' }], 'conn-B', 't');
    const rows = await allRows('orders');

    await service.submitGroup(perConnTpl, rows, { connectionId: 'conn-B' });

    expect(resolveByIdMock).toHaveBeenCalledWith('conn-B');
  });

  it('rejects (marks error, never calls the external system) when no opts.connectionId is given — there is no fallback connection', async () => {
    const perConnTpl = makeTemplate({
      idField: 'id',
      write: { scheduled: false, connections: [{ connectionId: 'conn-B', method: 'POST', path: '/invoices' }] },
    });
    resolveByIdMock = jest.fn().mockResolvedValue(conn);
    sendMock = jest.fn().mockResolvedValue({ status: 202, data: {} });
    service = new TableRowsService(dataSource, { resolveById: resolveByIdMock } as never, { send: sendMock } as never, {
      record: async () => ({}),
    } as never, { emit: async () => {} } as never);
    await service.ingest(perConnTpl, [{ id: 'A1', status: 'draft' }], 'conn-B', 't');
    const rows = await allRows('orders');

    const result = await service.submitGroup(perConnTpl, rows);

    expect(result?.status).toBe('error');
    expect(result?.error).toMatch(/not allowed to write back/);
    expect(resolveByIdMock).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalled();
    const [state] = await submissionState('orders');
    expect(state.submission_status).toBe('queued'); // stays retryable
    expect(state.write_status).toBe('error');
  });

  it('rejects (marks error) a connectionId with no write.connections rule', async () => {
    const perConnTpl = makeTemplate({
      idField: 'id',
      write: { scheduled: false, connections: [{ connectionId: 'conn-B', method: 'POST', path: '/invoices' }] },
    });
    resolveByIdMock = jest.fn().mockResolvedValue(conn);
    sendMock = jest.fn().mockResolvedValue({ status: 202, data: {} });
    service = new TableRowsService(dataSource, { resolveById: resolveByIdMock } as never, { send: sendMock } as never, {
      record: async () => ({}),
    } as never, { emit: async () => {} } as never);
    await service.ingest(perConnTpl, [{ id: 'A1', status: 'draft' }], 'conn-C', 't');
    const rows = await allRows('orders');

    const result = await service.submitGroup(perConnTpl, rows, { connectionId: 'conn-C' });

    expect(result?.status).toBe('error');
    expect(resolveByIdMock).not.toHaveBeenCalled();
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('records a reduced payload preview (first 2 rows + true total) on a successful send', async () => {
    const recordMock = jest.fn().mockResolvedValue({});
    resolveByIdMock = jest.fn().mockResolvedValue(conn);
    sendMock = jest.fn().mockResolvedValue({ status: 202, data: { ok: true } });
    service = new TableRowsService(dataSource, { resolveById: resolveByIdMock } as never, { send: sendMock } as never, { record: recordMock } as never, { emit: async () => {} } as never);
    await service.ingest(tpl, [{ id: 'A1' }, { id: 'A2' }, { id: 'A3' }], 'conn-1', 't');
    const rows = await allRows('orders');

    await service.submitGroup(tpl, rows, { connectionId: 'conn-1' });

    expect(recordMock).toHaveBeenCalledTimes(1);
    const arg = recordMock.mock.calls[0][0] as { rowCount: number; payloadPreview: { clientId: string; payload: unknown[] }; responseBody: unknown };
    expect(arg.rowCount).toBe(3);
    expect(arg.payloadPreview.payload).toHaveLength(3);
    expect(arg.payloadPreview.clientId).toBe('sii');
    expect(arg.responseBody ?? null).toBeNull(); // no body kept on a 2xx
  });

  it('uses the base method/path/query (phase="create", the default) even when update* overrides are configured', async () => {
    const overrideTpl = makeTemplate({
      idField: 'id',
      write: {
        scheduled: false,
        connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices', updateMethod: 'PATCH', updatePath: '/invoices/{id}' }],
      },
    });
    await buildService([{ id: 'A1', status: 'draft' }]);
    const rows = await allRows('orders');
    sendMock.mockResolvedValue({ status: 202, data: {} });

    await service.submitGroup(overrideTpl, rows, { connectionId: 'conn-1' });

    expect(sendMock).toHaveBeenCalledWith(conn, { method: 'POST', path: '/invoices', query: undefined }, expect.anything());
  });

  it('uses the update* override when phase="update" is passed explicitly', async () => {
    const overrideTpl = makeTemplate({
      idField: 'id',
      write: {
        scheduled: false,
        connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices', updateMethod: 'PATCH', updatePath: '/invoices/{id}' }],
      },
    });
    await buildService([{ id: 'A1', status: 'draft' }]);
    const rows = await allRows('orders');
    sendMock.mockResolvedValue({ status: 202, data: {} });

    await service.submitGroup(overrideTpl, rows, { connectionId: 'conn-1', phase: 'update' });

    expect(sendMock).toHaveBeenCalledWith(conn, { method: 'PATCH', path: '/invoices/{id}', query: undefined }, expect.anything());
  });

  it('phase="update" falls back to the base method/path/query when no update* override is set for that field', async () => {
    const partialTpl = makeTemplate({
      idField: 'id',
      // Only updateMethod is overridden — updatePath/updateQuery fall back to the base ones.
      write: { scheduled: false, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices', updateMethod: 'PATCH' }] },
    });
    await buildService([{ id: 'A1', status: 'draft' }]);
    const rows = await allRows('orders');
    sendMock.mockResolvedValue({ status: 202, data: {} });

    await service.submitGroup(partialTpl, rows, { connectionId: 'conn-1', phase: 'update' });

    expect(sendMock).toHaveBeenCalledWith(conn, { method: 'PATCH', path: '/invoices', query: undefined }, expect.anything());
  });

  it('records the external response body and a detailed error message on a non-2xx', async () => {
    const recordMock = jest.fn().mockResolvedValue({});
    resolveByIdMock = jest.fn().mockResolvedValue(conn);
    sendMock = jest.fn().mockResolvedValue({ status: 400, data: { code: 'E123', reason: 'bad NIF' } });
    service = new TableRowsService(dataSource, { resolveById: resolveByIdMock } as never, { send: sendMock } as never, { record: recordMock } as never, { emit: async () => {} } as never);
    await service.ingest(tpl, [{ id: 'A1' }], 'conn-1', 't');
    const rows = await allRows('orders');

    const result = await service.submitGroup(tpl, rows, { connectionId: 'conn-1' });

    expect(result?.status).toBe('error');
    expect(result?.error).toContain('400');
    expect(result?.error).toContain('bad NIF'); // body detail, not just the bare status
    const arg = recordMock.mock.calls[0][0] as { responseBody: unknown; errorMessage: string };
    expect(arg.responseBody).toEqual({ code: 'E123', reason: 'bad NIF' });
    expect(arg.errorMessage).toContain('bad NIF');
  });
});

describe('TableWriteBatchService — schedule-mode full sweep (table.write.batchSubmit)', () => {
  const conn: ResolvedSourceConnection = {
    id: 'conn-1',
    name: 'SII',
    clave: null,
    baseUrl: 'https://sii.test',
    authType: 'bearer',
    credentials: { token: 't' },
    defaultHeaders: {},
    active: true,
  };

  const tpl = makeTemplate({
    idField: 'id',
    write: {
      scheduled: true,
      connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }],
      batch: { groupBy: ['counterpartyTaxId'], maxBatchSize: 2 },
    },
  });

  let service: TableRowsService;
  let batchService: TableWriteBatchService;
  let sendMock: jest.Mock;
  let recordRunMock: jest.Mock;
  let templatesStub: { getByKey: jest.Mock };

  function build() {
    sendMock = jest.fn().mockResolvedValue({ status: 202, data: {} });
    const fakeConnections = { resolveById: jest.fn().mockResolvedValue(conn) };
    const fakeClient = { send: sendMock };
    recordRunMock = jest.fn().mockResolvedValue({});
    service = new TableRowsService(dataSource, fakeConnections as never, fakeClient as never, {
      record: recordRunMock,
    } as never, { emit: async () => {} } as never);
    templatesStub = { getByKey: jest.fn().mockResolvedValue(tpl) };
    batchService = new TableWriteBatchService(templatesStub as never, service, dataSource);
  }

  it('two overlapping sweeps send every row exactly once', async () => {
    build();
    // Slow vendor: both sweeps read the queued rows before either send returns.
    sendMock.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 50));
      return { status: 202, data: {} };
    });
    await service.ingest(
      tpl,
      [
        { id: 'A1', counterpartyTaxId: 'B123' },
        { id: 'A2', counterpartyTaxId: 'B123' },
        { id: 'A3', counterpartyTaxId: 'B123' },
        { id: 'A4', counterpartyTaxId: 'C456' },
      ],
      'conn-1',
      't1',
    );

    await Promise.all([batchService.submitAllQueued(tpl), batchService.submitAllQueued(tpl, 'manual')]);

    const sent = sendMock.mock.calls.flatMap((call) => payloadRows(call).map((r) => r.id)).sort();
    expect(sent).toEqual(['A1', 'A2', 'A3', 'A4']);
    const states = await submissionState('orders');
    expect(states.every((r) => r.submission_status === 'pending')).toBe(true);
  });

  it('partitions queued rows by groupBy and chunks each partition by maxBatchSize, without leaking across groups', async () => {
    build();
    // Group B123: 3 rows (maxBatchSize=2 → chunks of 2 + 1); group C456: 1 row.
    await service.ingest(
      tpl,
      [
        { id: 'A1', counterpartyTaxId: 'B123' },
        { id: 'A2', counterpartyTaxId: 'B123' },
        { id: 'A3', counterpartyTaxId: 'B123' },
        { id: 'A4', counterpartyTaxId: 'C456' },
      ],
      'conn-1',
      't1',
    );

    await batchService.submitAllQueued(tpl);

    expect(sendMock).toHaveBeenCalledTimes(3); // 2 chunks for B123 + 1 for C456
    const idsSent = sendMock.mock.calls.map((call) => payloadRows(call).map((r) => r.id).sort());
    expect(idsSent).toContainEqual(['A1', 'A2']);
    expect(idsSent).toContainEqual(['A3']);
    expect(idsSent).toContainEqual(['A4']);

    const state = await submissionState('orders');
    expect(state).toHaveLength(4);
    for (const row of state) expect(row.submission_status).toBe('pending');

    // One write-run recorded per outbound batch, tagged with the sweep trigger.
    expect(recordRunMock).toHaveBeenCalledTimes(3);
    for (const call of recordRunMock.mock.calls) {
      expect(call[0]).toMatchObject({ tableKey: 'orders', trigger: 'schedule', status: 'sent' });
    }
  });

  it('throws via trigger() when the template has no write config, without starting a background sweep', async () => {
    build();
    templatesStub.getByKey.mockResolvedValue({ ...tpl, write: null });

    await expect(batchService.trigger('orders')).rejects.toThrow(/no write config/);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('does nothing when no rows are queued', async () => {
    build();
    await batchService.submitAllQueued(tpl);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('never splits a group across the maxRecordsPerPoll cap — includes whole groups only, cap applied across groups', async () => {
    const cappedTpl = makeTemplate({
      idField: 'id',
      write: {
        scheduled: true,
        connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }],
        // groupBy so we prove the per-table cap includes WHOLE groups, never cutting one.
        batch: { groupBy: ['counterpartyTaxId'], maxRecordsPerPoll: 3 },
      },
    });
    build();
    templatesStub.getByKey.mockResolvedValue(cappedTpl);
    // Two groups of 2. Cap=3: one whole group (2) fits; adding the second (→4) would
    // exceed the cap, so it waits — a group is never cut just to fill the cap exactly.
    await service.ingest(
      cappedTpl,
      [
        { id: 'A1', counterpartyTaxId: 'B123' },
        { id: 'A2', counterpartyTaxId: 'B123' },
        { id: 'A3', counterpartyTaxId: 'C456' },
        { id: 'A4', counterpartyTaxId: 'C456' },
      ],
      'conn-1',
      't1',
    );

    await batchService.submitAllQueued(cappedTpl);

    // Exactly one whole group went out (2 rows), the other stays fully queued.
    const totalSent = sendMock.mock.calls.reduce((n, call) => n + payloadRows(call).length, 0);
    expect(totalSent).toBe(2);
    const state = await submissionState('orders');
    const pending = state.filter((r) => r.submission_status === 'pending');
    const queued = state.filter((r) => r.submission_status === 'queued');
    expect(pending).toHaveLength(2);
    expect(queued).toHaveLength(2);
    // The two sent rows belong to the SAME group; the two queued to the other — never a mix.
    const distinctGroups = async (ids: string[]): Promise<number> => {
      const rows: { tax: string }[] = await dataSource.query(
        `SELECT DISTINCT data->>'counterpartyTaxId' AS tax FROM table_rows WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      return rows.length;
    };
    expect(await distinctGroups(pending.map((r) => r.id))).toBe(1);
    expect(await distinctGroups(queued.map((r) => r.id))).toBe(1);

    // Next pass drains the remaining group.
    await batchService.submitAllQueued(cappedTpl);
    const after = await submissionState('orders');
    expect(after.filter((r) => r.submission_status === 'pending')).toHaveLength(4);
    expect(after.filter((r) => r.submission_status === 'queued')).toHaveLength(0);
  });

  it('submits queued rows even for a non-scheduled (manual) template — submitAllQueued is never gated by write.scheduled', async () => {
    const manualTpl = makeTemplate({
      idField: 'id',
      write: { scheduled: false, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }], batch: { groupBy: [] } },
    });
    build();
    templatesStub.getByKey.mockResolvedValue(manualTpl);
    // A non-scheduled table isn't swept by the internal cron, but an explicit
    // hub-triggered batchSubmit / force-submit still drains its queued rows.
    await service.ingest(manualTpl, [{ id: 'A1' }], 'conn-1', 't1');

    await batchService.submitAllQueued(manualTpl);

    expect(sendMock).toHaveBeenCalledTimes(1);
    const [row] = await submissionState('orders');
    expect(row.submission_status).toBe('pending');
  });

  it('submits each connection\'s queued rows through its own connection instead of the template default', async () => {
    const resolveByIdMock = jest.fn((id: string) => Promise.resolve({ ...conn, id }));
    const perConnTpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, connections: [{ connectionId: 'conn-A', method: 'POST', path: '/invoices' }, { connectionId: 'conn-B', method: 'POST', path: '/invoices' }], batch: { groupBy: [] } },
    });
    sendMock = jest.fn().mockResolvedValue({ status: 202, data: {} });
    const fakeClient = { send: sendMock };
    service = new TableRowsService(dataSource, { resolveById: resolveByIdMock } as never, fakeClient as never, {
      record: async () => ({}),
    } as never, { emit: async () => {} } as never);
    templatesStub = { getByKey: jest.fn().mockResolvedValue(perConnTpl) };
    batchService = new TableWriteBatchService(templatesStub as never, service, dataSource);

    await service.ingest(perConnTpl, [{ id: 'A1' }], 'conn-A', 't1');
    await service.ingest(perConnTpl, [{ id: 'B1' }], 'conn-B', 't2');

    await batchService.submitAllQueued(perConnTpl);

    expect(sendMock).toHaveBeenCalledTimes(2); // one batch per connection, never merged
    expect(resolveByIdMock).toHaveBeenCalledWith('conn-A');
    expect(resolveByIdMock).toHaveBeenCalledWith('conn-B');
    const state = await submissionState('orders');
    for (const row of state) expect(row.submission_status).toBe('pending');
  });

  it('trigger() with a connectionId only counts and sweeps that connection\'s queued rows', async () => {
    const resolveByIdMock = jest.fn((id: string) => Promise.resolve({ ...conn, id }));
    const perConnTpl = makeTemplate({
      idField: 'id',
      write: { scheduled: true, connections: [{ connectionId: 'conn-A', method: 'POST', path: '/invoices' }, { connectionId: 'conn-B', method: 'POST', path: '/invoices' }], batch: { groupBy: [] } },
    });
    sendMock = jest.fn().mockResolvedValue({ status: 202, data: {} });
    const fakeClient = { send: sendMock };
    service = new TableRowsService(dataSource, { resolveById: resolveByIdMock } as never, fakeClient as never, {
      record: async () => ({}),
    } as never, { emit: async () => {} } as never);
    templatesStub = { getByKey: jest.fn().mockResolvedValue(perConnTpl) };
    batchService = new TableWriteBatchService(templatesStub as never, service, dataSource);

    await service.ingest(perConnTpl, [{ id: 'A1' }], 'conn-A', 't1');
    await service.ingest(perConnTpl, [{ id: 'B1' }], 'conn-B', 't2');

    const { queued } = await batchService.trigger('orders', 'schedule', 'conn-A');
    expect(queued).toBe(1); // pre-count scoped to conn-A only

    // trigger() fires the actual sweep in the background — poll briefly instead
    // of assuming a fixed number of microtask ticks completes it.
    for (let i = 0; i < 50 && sendMock.mock.calls.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(resolveByIdMock).toHaveBeenCalledWith('conn-A');
    expect(resolveByIdMock).not.toHaveBeenCalledWith('conn-B');
    expect(await submissionStatusForDataId('orders', 'A1')).toBe('pending');
    expect(await submissionStatusForDataId('orders', 'B1')).toBe('queued'); // untouched — not in scope
  });

  it('runs a partition\'s chunks in parallel, up to the connection\'s configured `concurrency`', async () => {
    build();
    const connId = randomUUID();
    await dataSource.query(
      `INSERT INTO source_connections (id, name, base_url, concurrency) VALUES ($1, $2, $3, $4)`,
      [connId, `conc-test-${connId}`, 'https://sii.test', 3],
    );
    try {
      const concTpl = makeTemplate({
        idField: 'id',
        write: { scheduled: true, connections: [{ connectionId: connId, method: 'POST', path: '/invoices' }], batch: { groupBy: [], maxBatchSize: 1 } },
      });
      let inFlight = 0;
      let maxInFlight = 0;
      sendMock = jest.fn().mockImplementation(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 30));
        inFlight--;
        return { status: 202, data: {} };
      });
      const fakeConnections = { resolveById: jest.fn().mockResolvedValue({ ...conn, id: connId }) };
      const fakeClient = { send: sendMock };
      service = new TableRowsService(dataSource, fakeConnections as never, fakeClient as never, {
        record: recordRunMock,
      } as never, { emit: async () => {} } as never);
      templatesStub = { getByKey: jest.fn().mockResolvedValue(concTpl) };
      batchService = new TableWriteBatchService(templatesStub as never, service, dataSource);

      await service.ingest(
        concTpl,
        [{ id: 'A1' }, { id: 'A2' }, { id: 'A3' }, { id: 'A4' }, { id: 'A5' }, { id: 'A6' }],
        connId,
        't1',
      );

      await batchService.submitAllQueued(concTpl);

      expect(sendMock).toHaveBeenCalledTimes(6); // maxBatchSize=1 -> 6 chunks
      expect(maxInFlight).toBeGreaterThan(1); // proves chunks actually overlapped, not strictly sequential
      expect(maxInFlight).toBeLessThanOrEqual(3); // never exceeds the connection's concurrency=3

      // Regardless of which chunk finishes first, totals/state end up correct —
      // order isn't asserted here (unlike the concurrency=1 tests above), since
      // parallel completion order isn't deterministic.
      const state = await submissionState('orders');
      expect(state).toHaveLength(6);
      for (const row of state) expect(row.submission_status).toBe('pending');
      expect(recordRunMock).toHaveBeenCalledTimes(6);
    } finally {
      await dataSource.query(`DELETE FROM source_connections WHERE id = $1`, [connId]);
    }
  });

  it('keeps submitting the rest of a partition when one chunk fails, even with concurrency > 1', async () => {
    build();
    const connId = randomUUID();
    await dataSource.query(
      `INSERT INTO source_connections (id, name, base_url, concurrency) VALUES ($1, $2, $3, $4)`,
      [connId, `conc-fail-test-${connId}`, 'https://sii.test', 3],
    );
    try {
      const concTpl = makeTemplate({
        idField: 'id',
        write: { scheduled: true, connections: [{ connectionId: connId, method: 'POST', path: '/invoices' }], batch: { groupBy: [], maxBatchSize: 1 } },
      });
      sendMock = jest.fn().mockImplementation(async (_url: string, _method: string, body: { payload: { id: string }[] }) => {
        if (body.payload[0].id === 'A2') throw new Error('ECONNREFUSED');
        return { status: 202, data: {} };
      });
      const fakeConnections = { resolveById: jest.fn().mockResolvedValue({ ...conn, id: connId }) };
      const fakeClient = { send: sendMock };
      service = new TableRowsService(dataSource, fakeConnections as never, fakeClient as never, {
        record: recordRunMock,
      } as never, { emit: async () => {} } as never);
      templatesStub = { getByKey: jest.fn().mockResolvedValue(concTpl) };
      batchService = new TableWriteBatchService(templatesStub as never, service, dataSource);

      await service.ingest(concTpl, [{ id: 'A1' }, { id: 'A2' }, { id: 'A3' }], connId, 't1');

      await batchService.submitAllQueued(concTpl);

      expect(sendMock).toHaveBeenCalledTimes(3); // all 3 chunks attempted despite A2's failure
      expect(await submissionStatusForDataId('orders', 'A1')).toBe('pending');
      expect(await submissionStatusForDataId('orders', 'A2')).toBe('queued'); // reverted, eligible for retry
      expect(await submissionStatusForDataId('orders', 'A3')).toBe('pending');
    } finally {
      await dataSource.query(`DELETE FROM source_connections WHERE id = $1`, [connId]);
    }
  });

  it('splits a group into a create call and an update call when it mixes queued and revisado rows, each hitting its own method/path', async () => {
    const overrideTpl = makeTemplate({
      idField: 'id',
      write: {
        scheduled: true,
        editable: true,
        connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices', updateMethod: 'PATCH', updatePath: '/invoices/{id}' }],
      },
    });
    build();
    templatesStub.getByKey.mockResolvedValue(overrideTpl);
    await service.ingest(overrideTpl, [{ id: 'A1' }, { id: 'A2' }], 'conn-1', 't1');
    // Simulate A2 having been edited by a human (updateAndWrite marks 'revisado').
    await dataSource.query(`UPDATE table_rows SET submission_status = 'revisado' WHERE (data ->> 'id') = 'A2'`);

    await batchService.submitAllQueued(overrideTpl);

    expect(sendMock).toHaveBeenCalledTimes(2); // never merged into one call despite sharing table/connection
    // Payload items are `{internal_ref: <row uuid>, ...data}`, so `id` is the data id.
    const createCall = sendMock.mock.calls.find((c: unknown[]) => payloadRows(c).some((r) => r.id === 'A1'));
    const updateCall = sendMock.mock.calls.find((c: unknown[]) => payloadRows(c).some((r) => r.id === 'A2'));
    expect(createCall![1]).toEqual({ method: 'POST', path: '/invoices', query: undefined });
    expect(updateCall![1]).toEqual({ method: 'PATCH', path: '/invoices/{id}', query: undefined });
  });
});

describe('TableWriteBatchService — submitByIds (force-submit a selection, table.write.submitRows)', () => {
  const conn: ResolvedSourceConnection = {
    id: 'conn-1',
    name: 'SII',
    clave: null,
    baseUrl: 'https://sii.test',
    authType: 'bearer',
    credentials: { token: 't' },
    defaultHeaders: {},
    active: true,
  };

  let service: TableRowsService;
  let batchService: TableWriteBatchService;
  let sendMock: jest.Mock;

  function build(tpl: TableTemplate, resolveById?: jest.Mock) {
    sendMock = jest.fn().mockResolvedValue({ status: 202, data: {} });
    const fakeConnections = { resolveById: resolveById ?? jest.fn().mockResolvedValue(conn) };
    service = new TableRowsService(dataSource, fakeConnections as never, { send: sendMock } as never, {
      record: async () => ({}),
    } as never, { emit: async () => {} } as never);
    const templatesStub = { getByKey: jest.fn().mockResolvedValue(tpl) };
    batchService = new TableWriteBatchService(templatesStub as never, service, dataSource);
  }

  it('submits the selected queued/error/pending rows and skips only the already accepted ones', async () => {
    const tpl = makeTemplate({ idField: 'id', write: { scheduled: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }], batch: { groupBy: [] } } });
    build(tpl);
    await service.ingest(tpl, [{ id: 'A1' }, { id: 'A2' }, { id: 'A3' }], 'conn-1', 't1');
    // A2 sent without a vendor result yet (pending): re-sendable by force-submit (the FE asks for an
    // extra confirmation first). A3 already terminal (CORRECTO) — must not be re-sent.
    await dataSource.query(`UPDATE table_rows SET submission_status = 'pending' WHERE table_key = 'orders' AND (data ->> 'id') = 'A2'`);
    await dataSource.query(`UPDATE table_rows SET submission_status = 'CORRECTO' WHERE table_key = 'orders' AND (data ->> 'id') = 'A3'`);

    const ids = await Promise.all(['A1', 'A2', 'A3'].map((d) => rowIdForDataId('orders', d)));
    const result = await batchService.submitByIds('orders', ids);

    expect(result).toEqual({ submitted: 2, skipped: 1 });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(payloadRows(sendMock.mock.calls[0]).map((r) => r.id).sort()).toEqual(['A1', 'A2']); // A3 not sent
    expect(await submissionStatusForDataId('orders', 'A1')).toBe('pending'); // freshly sent → provider ack
    expect(await submissionStatusForDataId('orders', 'A2')).toBe('pending'); // re-sent → provider ack
    expect(await submissionStatusForDataId('orders', 'A3')).toBe('CORRECTO'); // untouched
  });

  it('re-sends an SII-rejected (ERROR) selected row', async () => {
    const tpl = makeTemplate({ idField: 'id', write: { scheduled: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }], batch: { groupBy: [] } } });
    build(tpl);
    await service.ingest(tpl, [{ id: 'A1' }], 'conn-1', 't1');
    await dataSource.query(`UPDATE table_rows SET submission_status = 'ERROR' WHERE table_key = 'orders' AND (data ->> 'id') = 'A1'`);

    const result = await batchService.submitByIds('orders', [await rowIdForDataId('orders', 'A1')]);

    expect(result).toEqual({ submitted: 1, skipped: 0 });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(await submissionStatusForDataId('orders', 'A1')).toBe('pending');
  });

  it('partitions the selection per ingestion connection (each through its own connection)', async () => {
    const resolveByIdMock = jest.fn((id: string) => Promise.resolve({ ...conn, id }));
    const perConnTpl = makeTemplate({ idField: 'id', write: { scheduled: true, connections: [{ connectionId: 'conn-A', method: 'POST', path: '/invoices' }, { connectionId: 'conn-B', method: 'POST', path: '/invoices' }], batch: { groupBy: [] } } });
    build(perConnTpl, resolveByIdMock);
    await service.ingest(perConnTpl, [{ id: 'A1' }], 'conn-A', 't1');
    await service.ingest(perConnTpl, [{ id: 'B1' }], 'conn-B', 't2');

    const ids = [await rowIdForDataId('orders', 'A1'), await rowIdForDataId('orders', 'B1')];
    const result = await batchService.submitByIds('orders', ids);

    expect(result).toEqual({ submitted: 2, skipped: 0 });
    expect(sendMock).toHaveBeenCalledTimes(2); // never merged across connections
    expect(resolveByIdMock).toHaveBeenCalledWith('conn-A');
    expect(resolveByIdMock).toHaveBeenCalledWith('conn-B');
  });

  it('force-submit rejects rows from a connection with no write.connections rule — no HTTP call, marked error', async () => {
    const resolveByIdMock = jest.fn((id: string) => Promise.resolve({ ...conn, id }));
    const tpl = makeTemplate({
      idField: 'id',
      write: {
        scheduled: true,
        connections: [{ connectionId: 'conn-A', method: 'POST', path: '/invoices' }],
        batch: { groupBy: [] },
      },
    });
    build(tpl, resolveByIdMock);
    await service.ingest(tpl, [{ id: 'A1' }], 'conn-A', 't1');
    await service.ingest(tpl, [{ id: 'B1' }], 'conn-B', 't2');

    const ids = [await rowIdForDataId('orders', 'A1'), await rowIdForDataId('orders', 'B1')];
    const result = await batchService.submitByIds('orders', ids);

    expect(result).toEqual({ submitted: 2, skipped: 0 }); // both were eligible; conn-B's just fails to send
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(resolveByIdMock).toHaveBeenCalledWith('conn-A');
    expect(resolveByIdMock).not.toHaveBeenCalledWith('conn-B');

    expect(await submissionStatusForDataId('orders', 'A1')).toBe('pending');
    const [rowB] = await dataSource.query(
      `SELECT write_status, write_error, submission_status FROM table_rows WHERE table_key = 'orders' AND (data ->> 'id') = 'B1'`,
    );
    expect(rowB.write_status).toBe('error');
    expect(rowB.write_error).toMatch(/not allowed to write back/);
    expect(rowB.submission_status).toBe('queued'); // stays retryable
  });

  it('a connectionId scopes the selection (rows from other connections are skipped)', async () => {
    const resolveByIdMock = jest.fn((id: string) => Promise.resolve({ ...conn, id }));
    const perConnTpl = makeTemplate({ idField: 'id', write: { scheduled: true, connections: [{ connectionId: 'conn-A', method: 'POST', path: '/invoices' }, { connectionId: 'conn-B', method: 'POST', path: '/invoices' }], batch: { groupBy: [] } } });
    build(perConnTpl, resolveByIdMock);
    await service.ingest(perConnTpl, [{ id: 'A1' }], 'conn-A', 't1');
    await service.ingest(perConnTpl, [{ id: 'B1' }], 'conn-B', 't2');

    const ids = [await rowIdForDataId('orders', 'A1'), await rowIdForDataId('orders', 'B1')];
    const result = await batchService.submitByIds('orders', ids, 'conn-A');

    expect(result).toEqual({ submitted: 1, skipped: 1 });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(resolveByIdMock).toHaveBeenCalledWith('conn-A');
    expect(resolveByIdMock).not.toHaveBeenCalledWith('conn-B');
    expect(await submissionStatusForDataId('orders', 'B1')).toBe('queued'); // out of scope, untouched
  });

  it('respects write.batch.groupBy and maxBatchSize when partitioning the selection', async () => {
    const tpl = makeTemplate({ idField: 'id', write: { scheduled: true, connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }], batch: { groupBy: ['counterpartyTaxId'], maxBatchSize: 2 } } });
    build(tpl);
    await service.ingest(tpl, [
      { id: 'A1', counterpartyTaxId: 'B123' },
      { id: 'A2', counterpartyTaxId: 'B123' },
      { id: 'A3', counterpartyTaxId: 'B123' },
      { id: 'A4', counterpartyTaxId: 'C456' },
    ], 'conn-1', 't1');

    const ids = await Promise.all(['A1', 'A2', 'A3', 'A4'].map((d) => rowIdForDataId('orders', d)));
    const result = await batchService.submitByIds('orders', ids);

    expect(result).toEqual({ submitted: 4, skipped: 0 });
    expect(sendMock).toHaveBeenCalledTimes(3); // B123 → chunks of 2+1, C456 → 1
    const idsSent = sendMock.mock.calls.map((call) => payloadRows(call).length).sort();
    expect(idsSent).toEqual([1, 1, 2]);
  });

  it('throws when the template has no write config', async () => {
    const tpl = makeTemplate({ idField: 'id', write: null });
    build(tpl);
    await service.ingest(makeTemplate({ idField: 'id' }), [{ id: 'A1' }], '', 't1');
    await expect(batchService.submitByIds('orders', [await rowIdForDataId('orders', 'A1')])).rejects.toThrow(/no write config/);
  });
});

describe('SiiResultProcessor — inbound SII-result correlation by internal_ref', () => {
  async function seedRow(data: Record<string, unknown>): Promise<string> {
    const [{ id }]: { id: string }[] = await dataSource.query(
      `INSERT INTO table_rows (table_key, connection_id, data, submission_status)
       VALUES ('orders', '', $1::jsonb, 'pending') RETURNING id`,
      [JSON.stringify(data)],
    );
    return id;
  }

  function processJob(payload: unknown, columns: TableColumnDef[] = []): Promise<void> {
    const templatesService = {
      findByKey: async (key: string) => (key === 'orders' ? makeTemplate({ columns }) : null),
    } as unknown as TableTemplatesService;
    const processor = new SiiResultProcessor(dataSource, templatesService);
    return processor.process({ data: { payload } } as never);
  }

  it('updates only submission_status/sii_response for the matching row — never touching data or id', async () => {
    const rowId = await seedRow({ status: 'draft', amount: 100 });

    await processJob({ state: 'ERROR', errorCode: '4114', internal_ref: rowId, timestamp: 't', siiResponse: 'boom' });

    const [row] = await dataSource.query(
      `SELECT data, submission_status, sii_response FROM table_rows WHERE id = $1`,
      [rowId],
    );
    expect(row.data).toEqual({ status: 'draft', amount: 100 });
    expect(row.submission_status).toBe('ERROR');
    expect(row.sii_response).toMatchObject({ internal_ref: rowId, state: 'ERROR' });
  });

  it('applies a batch (array) callback to every matching row in one pass', async () => {
    const idA = await seedRow({ n: 1 });
    const idB = await seedRow({ n: 2 });

    await processJob([
      { state: 'CORRECTO', internal_ref: idA },
      { state: 'ERROR', internal_ref: idB },
    ]);

    const rows: { id: string; submission_status: string }[] = await dataSource.query(
      `SELECT id, submission_status FROM table_rows WHERE table_key = 'orders' ORDER BY id`,
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: idA, submission_status: 'CORRECTO' },
        { id: idB, submission_status: 'ERROR' },
      ]),
    );
  });

  it('ignores an unknown internal_ref without failing the rest of the batch, warning only for the unmatched one', async () => {
    const idKnown = await seedRow({ n: 1 });
    const unknownRef = randomUUID();
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await expect(
      processJob([
        { state: 'ERROR', internal_ref: unknownRef },
        { state: 'CORRECTO', internal_ref: idKnown },
      ]),
    ).resolves.toBeUndefined();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(unknownRef));
    warnSpy.mockRestore();

    const [row] = await dataSource.query(`SELECT submission_status FROM table_rows WHERE id = $1`, [idKnown]);
    expect(row.submission_status).toBe('CORRECTO');
  });

  it("merges errorCode/errorMessage into data.error_code/data.error_message when the template declares those columns", async () => {
    const rowId = await seedRow({ status: 'draft' });

    await processJob(
      { state: 'ERROR', errorCode: '4114', errorMessage: 'bad NIF', internal_ref: rowId },
      [
        { key: 'status', label: 'Status', type: 'string' },
        { key: 'error_code', label: 'Código de error', type: 'string' },
        { key: 'error_message', label: 'Mensaje de error', type: 'string' },
      ],
    );

    const [row] = await dataSource.query(`SELECT data FROM table_rows WHERE id = $1`, [rowId]);
    expect(row.data).toEqual({ status: 'draft', error_code: '4114', error_message: 'bad NIF' });
  });

  it('leaves data untouched when the template does not declare error_code/error_message columns', async () => {
    const rowId = await seedRow({ status: 'draft' });

    await processJob({ state: 'ERROR', errorCode: '4114', errorMessage: 'bad NIF', internal_ref: rowId });

    const [row] = await dataSource.query(`SELECT data FROM table_rows WHERE id = $1`, [rowId]);
    expect(row.data).toEqual({ status: 'draft' });
  });
});

describe('TableRowsService — load staging & sealing (batched ingestion units)', () => {
  let service: TableRowsService;
  const stagedTpl = makeTemplate({
    idField: 'id',
    write: {
      scheduled: true,
      connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }],
      batch: { groupBy: ['counterpartyTaxId'] },
    },
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE table_loads');
    await dataSource.query('TRUNCATE table_load_batches');
    service = new TableRowsService(dataSource, {} as never, {} as never, { record: async () => ({}) } as never, { emit: async () => {} } as never);
  });

  const statusOf = (dataId: string) => submissionStatusForDataId('orders', dataId);

  it('lands rows staged (not sweepable) and only flips them to queued when the load seals', async () => {
    // Two batches of one load; the group ('B123') straddles the batch boundary.
    await service.ingest(stagedTpl, [{ id: 'A1', counterpartyTaxId: 'B123' }], 'conn-1', 't', { loadId: 'L1', batchIndex: 0 });
    await service.ingest(stagedTpl, [{ id: 'A2', counterpartyTaxId: 'B123' }], 'conn-1', 't', { loadId: 'L1', batchIndex: 1 });

    expect(await statusOf('A1')).toBe('staged');
    expect(await statusOf('A2')).toBe('staged');
    // Nothing is sweepable while the load is incomplete.
    expect(await fetchQueuedRowsCapped(dataSource, 'orders', 10_000)).toHaveLength(0);

    // Seal: 2 batches expected, both arrived → the whole load flips atomically.
    await service.sealLoad(stagedTpl, 'L1', 2, 'conn-1');
    expect(await statusOf('A1')).toBe('queued');
    expect(await statusOf('A2')).toBe('queued');
    expect(await fetchQueuedRowsCapped(dataSource, 'orders', 10_000)).toHaveLength(2);
  });

  it('seals correctly when the seal event arrives BEFORE the last batch (order-independent)', async () => {
    await service.ingest(stagedTpl, [{ id: 'A1', counterpartyTaxId: 'B123' }], 'conn-1', 't', { loadId: 'L2', batchIndex: 0 });
    // Seal arrives before batch 1: expected is set, but received (1) < 2 → no flip yet.
    await service.sealLoad(stagedTpl, 'L2', 2, 'conn-1');
    expect(await statusOf('A1')).toBe('staged');
    // Last batch lands → completes the count → flips the whole load.
    await service.ingest(stagedTpl, [{ id: 'A2', counterpartyTaxId: 'B123' }], 'conn-1', 't', { loadId: 'L2', batchIndex: 1 });
    expect(await statusOf('A1')).toBe('queued');
    expect(await statusOf('A2')).toBe('queued');
  });

  it('does not double-count a re-delivered batch (same batch_index) — stays unsealed until the real last batch', async () => {
    await service.ingest(stagedTpl, [{ id: 'A1', counterpartyTaxId: 'B123' }], 'conn-1', 't', { loadId: 'L3', batchIndex: 0 });
    // Batch 0 re-delivered (retry) — must not count as a second distinct batch.
    await service.ingest(stagedTpl, [{ id: 'A1', counterpartyTaxId: 'B123' }], 'conn-1', 't', { loadId: 'L3', batchIndex: 0 });
    await service.sealLoad(stagedTpl, 'L3', 2, 'conn-1');
    expect(await statusOf('A1')).toBe('staged'); // still incomplete: only batch 0 truly arrived
    await service.ingest(stagedTpl, [{ id: 'A2', counterpartyTaxId: 'B123' }], 'conn-1', 't', { loadId: 'L3', batchIndex: 1 });
    expect(await statusOf('A1')).toBe('queued');
    expect(await statusOf('A2')).toBe('queued');
  });

  it('routes rows of an already-sealed load straight to queued (late/duplicate batch after seal)', async () => {
    await service.ingest(stagedTpl, [{ id: 'A1', counterpartyTaxId: 'B123' }], 'conn-1', 't', { loadId: 'L4', batchIndex: 0 });
    await service.sealLoad(stagedTpl, 'L4', 1, 'conn-1');
    expect(await statusOf('A1')).toBe('queued');
    // A late batch for the same (already sealed) load must not re-stage anything.
    await service.ingest(stagedTpl, [{ id: 'A9', counterpartyTaxId: 'B123' }], 'conn-1', 't', { loadId: 'L4', batchIndex: 5 });
    expect(await statusOf('A9')).toBe('queued');
  });

  it('an event without loadMeta lands queued directly (webhook / small file — no regression)', async () => {
    await service.ingest(stagedTpl, [{ id: 'W1', counterpartyTaxId: 'B123' }], 'conn-1', 't');
    expect(await statusOf('W1')).toBe('queued');
  });

  it('a load re-stages a pending row only when it brings changed data, and presents it on seal', async () => {
    await service.ingest(stagedTpl, [{ id: 'P1', counterpartyTaxId: 'B123', total: 10 }, { id: 'P2', counterpartyTaxId: 'B123', total: 5 }], 'conn-1', 't');
    await dataSource.query(`UPDATE table_rows SET submission_status = 'pending', batch_id = 'B-1' WHERE (data->>'id') IN ('P1', 'P2')`);

    // Corrected file: P1 changes, P2 comes back identical.
    await service.ingest(stagedTpl, [{ id: 'P1', counterpartyTaxId: 'B123', total: 12 }, { id: 'P2', counterpartyTaxId: 'B123', total: 5 }], 'conn-1', 't', { loadId: 'L6', batchIndex: 0 });
    expect(await statusOf('P1')).toBe('staged');
    expect(await statusOf('P2')).toBe('pending');

    await service.sealLoad(stagedTpl, 'L6', 1, 'conn-1');
    expect(await statusOf('P1')).toBe('queued');
    expect(await statusOf('P2')).toBe('pending');
    const [p2] = await dataSource.query(`SELECT batch_id FROM table_rows WHERE (data->>'id') = 'P2'`);
    expect(p2.batch_id).toBe('B-1');
  });

  it('a load re-stages a row rejected by SII ("ERROR") and presents it on seal, like a plain reload', async () => {
    await service.ingest(stagedTpl, [{ id: 'E1', counterpartyTaxId: 'B123', total: 10 }], 'conn-1', 't');
    await dataSource.query(`UPDATE table_rows SET submission_status = 'ERROR', batch_id = 'B-2' WHERE (data->>'id') = 'E1'`);

    await service.ingest(stagedTpl, [{ id: 'E1', counterpartyTaxId: 'B123', total: 11 }], 'conn-1', 't', { loadId: 'L7', batchIndex: 0 });
    expect(await statusOf('E1')).toBe('staged');

    await service.sealLoad(stagedTpl, 'L7', 1, 'conn-1');
    expect(await statusOf('E1')).toBe('queued');
  });

  it('force-submit never expands into staged rows (neither by id nor by group sibling)', async () => {
    await service.ingest(stagedTpl, [{ id: 'S1', counterpartyTaxId: 'B123' }], 'conn-1', 't', { loadId: 'L5', batchIndex: 0 });
    const rowId = await rowIdForDataId('orders', 'S1');
    expect(await fetchRowsByIds(dataSource, 'orders', [rowId])).toHaveLength(0);
    const [{ group_id }]: { group_id: string }[] = await dataSource.query(
      `SELECT group_id FROM table_rows WHERE (data->>'id') = 'S1'`,
    );
    expect(await fetchRowsByGroupIds(dataSource, 'orders', [group_id])).toHaveLength(0);
  });
});
