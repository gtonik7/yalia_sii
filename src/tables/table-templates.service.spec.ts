import { TableTemplatesService } from './table-templates.service';
import type { UpsertTableTemplateDto } from './dto/upsert-table-template.dto';
import type { TableTemplate } from './entities/table-template.entity';

function makeDto(over: Partial<UpsertTableTemplateDto> = {}): UpsertTableTemplateDto {
  return {
    key: 'emitidas',
    label: 'Emitidas',
    columns: [
      { key: 'id', label: 'ID', type: 'string' },
      { key: 'counterpartyTaxId', label: 'NIF contraparte', type: 'string' },
      { key: 'invoiceType', label: 'Tipo', type: 'string' },
    ],
    idField: 'id',
    ...over,
  } as UpsertTableTemplateDto;
}

describe('TableTemplatesService — validate() write.batch.groupBy', () => {
  let service: TableTemplatesService;
  let repo: { exists: jest.Mock; create: jest.Mock; save: jest.Mock; merge: jest.Mock };
  let indexes: { syncIndexes: jest.Mock };

  beforeEach(() => {
    repo = {
      exists: jest.fn().mockResolvedValue(false),
      create: jest.fn((v) => v),
      save: jest.fn((v) => v),
      merge: jest.fn((_target, v) => v),
    };
    indexes = { syncIndexes: jest.fn().mockResolvedValue(undefined) };
    service = new TableTemplatesService(repo as never, indexes as never);
  });

  it('rejects a write.batch.groupBy key that is not one of the columns', async () => {
    const dto = makeDto({
      write: {
        connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }],
        scheduled: false,
        editable: true,
        batch: { groupBy: ['notAColumn'] },
      },
    });

    await expect(service.create(dto)).rejects.toThrow(/write.batch.groupBy "notAColumn" is not one of the columns/);
  });

  it('accepts a write.batch.groupBy made of real columns and carries scheduled/batch into the saved entity', async () => {
    const dto = makeDto({
      write: {
        connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }],
        scheduled: true,
        editable: true,
        batch: { groupBy: ['counterpartyTaxId', 'invoiceType'], maxBatchSize: 50 },
      },
    });

    const saved = (await service.create(dto)) as TableTemplate;

    expect(saved.write).toEqual({
      connections: [{ connectionId: 'conn-1', method: 'POST', path: '/invoices' }],
      scheduled: true,
      editable: true,
      batch: { groupBy: ['counterpartyTaxId', 'invoiceType'], maxBatchSize: 50 },
    });
    expect(indexes.syncIndexes).toHaveBeenCalled();
  });

  it('rejects a write.connections rule whose path uses {id} without an idField', async () => {
    const dto = makeDto({
      idField: '',
      write: {
        connections: [{ connectionId: 'conn-1', method: 'PUT', path: '/invoices/{id}' }],
        scheduled: false,
        editable: true,
      },
    });

    await expect(service.create(dto)).rejects.toThrow(/write\.connections\["conn-1"\]\.path uses \{id\}/);
  });

  it('rejects a write.connections list with a duplicate connectionId', async () => {
    const dto = makeDto({
      write: {
        connections: [
          { connectionId: 'conn-1', method: 'POST', path: '/a' },
          { connectionId: 'conn-1', method: 'PUT', path: '/b' },
        ],
        scheduled: false,
        editable: true,
      },
    });

    await expect(service.create(dto)).rejects.toThrow(/duplicate rule for connection "conn-1"/);
  });

  it('rejects a write.connections list with two generic (connectionless) rules', async () => {
    const dto = makeDto({
      write: {
        connections: [
          { method: 'POST', path: '/a' },
          { method: 'PUT', path: '/b' },
        ],
        scheduled: false,
        editable: true,
      },
    });

    await expect(service.create(dto)).rejects.toThrow(/only have one generic \(connectionless\) rule/);
  });
});

describe('TableTemplatesService — bulkImport()', () => {
  let service: TableTemplatesService;
  let existing: Set<string>;
  let repo: Record<string, jest.Mock>;

  beforeEach(() => {
    existing = new Set(['ya-existe']);
    repo = {
      exists: jest.fn(async ({ where }: { where: { key: string } }) => existing.has(where.key)),
      findOne: jest.fn(async ({ where }: { where: { key: string } }) => (existing.has(where.key) ? { key: where.key } : null)),
      create: jest.fn((v) => v),
      save: jest.fn((v) => v),
      merge: jest.fn((_t, v) => v),
    };
    const indexes = { syncIndexes: jest.fn().mockResolvedValue(undefined) };
    service = new TableTemplatesService(repo as never, indexes as never);
  });

  it('creates valid items, skips existing ones and reports invalid/duplicate items without stopping', async () => {
    const res = await service.bulkImport([
      makeDto({ key: 'nueva' }),
      makeDto({ key: 'ya-existe' }),
      { key: 'sin-columnas', label: 'X' },
      makeDto({ key: 'nueva' }),
      'basura',
    ]);

    expect(res.results.map((r) => [r.key, r.status])).toEqual([
      ['nueva', 'created'],
      ['ya-existe', 'skipped'],
      ['sin-columnas', 'error'],
      ['nueva', 'error'],
      ['#4', 'error'],
    ]);
    expect(res).toMatchObject({ created: 1, updated: 0, skipped: 1, failed: 3 });
    expect(res.results[2].error).toMatch(/columns/);
  });

  it('updates existing keys when onExisting = update', async () => {
    const res = await service.bulkImport([makeDto({ key: 'ya-existe' })], 'update');
    expect(res.results[0].status).toBe('updated');
  });
});
