import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { plainToInstance } from 'class-transformer';
import { validate as validateDto, type ValidationError } from 'class-validator';
import { TableTemplate } from './entities/table-template.entity';
import { UpsertTableTemplateDto } from './dto/upsert-table-template.dto';
import { TableIndexManagerService } from './table-index-manager.service';

/** Qué hacer en un alta múltiple cuando la `key` ya existe. */
export type BulkOnExisting = 'skip' | 'update';

export interface BulkImportItemResult {
    /** `key` del elemento, o `#<índice>` si no traía una. */
    key: string;
    status: 'created' | 'updated' | 'skipped' | 'error';
    error?: string;
}

export interface BulkImportResult {
    created: number;
    updated: number;
    skipped: number;
    failed: number;
    results: BulkImportItemResult[];
}

@Injectable()
export class TableTemplatesService {
    constructor(
        @InjectRepository(TableTemplate)
        private readonly repo: Repository<TableTemplate>,
        private readonly indexes: TableIndexManagerService
    ) {}

    /** Reject templates whose idField/defaultSort/duplicate columns are incoherent. */
    private validate(dto: UpsertTableTemplateDto): void {
        if (!dto.columns.length) {
            throw new BadRequestException('A template needs at least one column');
        }
        const keys = new Set<string>();
        for (const c of dto.columns) {
            if (keys.has(c.key)) throw new BadRequestException(`Duplicate column key "${c.key}"`);
            keys.add(c.key);
        }
        if (dto.idField && !keys.has(dto.idField)) {
            throw new BadRequestException(`idField "${dto.idField}" is not one of the columns`);
        }
        if (dto.idFields?.length) {
            if (dto.idField) {
                throw new BadRequestException('idField and idFields are mutually exclusive — use one or the other');
            }
            for (const f of dto.idFields) {
                if (!keys.has(f)) throw new BadRequestException(`idFields "${f}" is not one of the columns`);
            }
        }
        if (dto.recencyField) {
            if (!dto.idField && !dto.idFields?.length) {
                throw new BadRequestException('recencyField requires idField or idFields to be set');
            }
            if (!keys.has(dto.recencyField)) {
                throw new BadRequestException(`recencyField "${dto.recencyField}" is not one of the columns`);
            }
        }
        if (dto.defaultSort) {
            if (!keys.has(dto.defaultSort.key)) {
                throw new BadRequestException(`defaultSort.key "${dto.defaultSort.key}" is not one of the columns`);
            }
            const col = dto.columns.find((c) => c.key === dto.defaultSort!.key);
            if (col && !col.sortable) {
                throw new BadRequestException(`defaultSort.key "${dto.defaultSort.key}" must be a sortable column`);
            }
        }
        if (dto.write) {
            const seenConnections = new Set<string>();
            let seenGeneric = false;
            for (const rule of dto.write.connections) {
                const label = rule.connectionId ?? '(genérico)';
                if (!rule.connectionId) {
                    if (seenGeneric) throw new BadRequestException('write.connections may only have one generic (connectionless) rule');
                    seenGeneric = true;
                } else {
                    if (seenConnections.has(rule.connectionId)) {
                        throw new BadRequestException(`write.connections has a duplicate rule for connection "${rule.connectionId}"`);
                    }
                    seenConnections.add(rule.connectionId);
                }
                if ((rule.path.includes('{id}') || rule.updatePath?.includes('{id}') || rule.deletePath?.includes('{id}')) && !dto.idField && !dto.idFields?.length) {
                    // Without idField/idFields, {id} would resolve against the internal
                    // row id, which is almost never a valid identifier for the external system.
                    throw new BadRequestException(
                        `write.connections["${label}"].path uses {id} but the table has no idField — it would resolve against the internal row id, not a valid external identifier`
                    );
                }
            }
        }
        if (dto.write?.batch) {
            for (const groupKey of dto.write.batch.groupBy) {
                if (!keys.has(groupKey)) {
                    throw new BadRequestException(`write.batch.groupBy "${groupKey}" is not one of the columns`);
                }
            }
        }
    }

    findAll(): Promise<TableTemplate[]> {
        return this.repo.find({ order: { label: 'ASC' } });
    }

    findByKey(key: string): Promise<TableTemplate | null> {
        return this.repo.findOne({ where: { key } });
    }

    async getByKey(key: string): Promise<TableTemplate> {
        const tpl = await this.findByKey(key);
        if (!tpl) throw new NotFoundException(`Template "${key}" not found`);
        return tpl;
    }

    async create(dto: UpsertTableTemplateDto): Promise<TableTemplate> {
        this.validate(dto);
        if (await this.repo.exists({ where: { key: dto.key } })) {
            throw new BadRequestException(`Template "${dto.key}" already exists`);
        }
        const saved = await this.repo.save(this.repo.create(this.toEntity(dto)));
        await this.indexes.syncIndexes(null, saved);
        return saved;
    }

    /**
     * Alta de varias plantillas de una vez (JSON pegado en la UI o devuelto por la
     * conexión). Cada elemento se valida y registra por separado: uno inválido no
     * bloquea a los demás, y el resultado dice qué pasó con cada uno.
     */
    async bulkImport(items: unknown[], onExisting: BulkOnExisting = 'skip'): Promise<BulkImportResult> {
        const results: BulkImportItemResult[] = [];
        const seen = new Set<string>();

        for (const [i, item] of items.entries()) {
            const rawKey = item && typeof item === 'object' ? (item as Record<string, unknown>).key : undefined;
            const key = typeof rawKey === 'string' && rawKey ? rawKey : `#${i}`;
            try {
                if (seen.has(key)) throw new BadRequestException(`"${key}" aparece repetida en el array`);
                seen.add(key);

                const dto = plainToInstance(UpsertTableTemplateDto, item);
                const errors = await validateDto(dto, { whitelist: true });
                if (errors.length) throw new BadRequestException(flattenValidationErrors(errors).join('; '));

                if (await this.repo.exists({ where: { key: dto.key } })) {
                    if (onExisting === 'skip') {
                        results.push({ key, status: 'skipped' });
                        continue;
                    }
                    await this.update(dto.key, dto);
                    results.push({ key, status: 'updated' });
                } else {
                    await this.create(dto);
                    results.push({ key, status: 'created' });
                }
            } catch (err) {
                results.push({ key, status: 'error', error: err instanceof Error ? err.message : String(err) });
            }
        }

        const count = (s: BulkImportItemResult['status']) => results.filter((r) => r.status === s).length;
        return { created: count('created'), updated: count('updated'), skipped: count('skipped'), failed: count('error'), results };
    }

    async update(key: string, dto: UpsertTableTemplateDto): Promise<TableTemplate> {
        this.validate(dto);
        const existing = await this.getByKey(key);
        if (dto.key !== key && (await this.repo.exists({ where: { key: dto.key } }))) {
            throw new BadRequestException(`Template "${dto.key}" already exists`);
        }
        const saved = await this.repo.save(this.repo.merge(this.repo.create(existing), this.toEntity(dto)));
        await this.indexes.syncIndexes(existing, saved);
        return saved;
    }

    async remove(key: string): Promise<{ ok: true }> {
        const existing = await this.getByKey(key);
        await this.indexes.dropAllIndexes(existing);
        const res = await this.repo.delete({ key });
        if (res.affected === 0) throw new NotFoundException(`Template "${key}" not found`);
        return { ok: true };
    }

    private toEntity(dto: UpsertTableTemplateDto): Partial<TableTemplate> {
        return {
            key: dto.key,
            label: dto.label,
            description: dto.description ?? null,
            idField: dto.idFields?.length ? '' : dto.idField ?? '',
            idFields: dto.idFields?.length ? dto.idFields : null,
            recencyField: dto.recencyField ?? '',
            columns: dto.columns.map((c) => ({
                key: c.key,
                label: c.label,
                type: c.type,
                filterable: c.filterable ?? false,
                sortable: c.sortable ?? false,
                hidden: c.hidden ?? false,
                // Hidden implies read-only: a field that isn't shown anywhere can't be
                // edited either. Enforced here so it also holds for columns set via
                // the raw JSON editor, not just the form's switches.
                readOnly: c.hidden ? true : (c.readOnly ?? false),
                excludeFromPayload: c.excludeFromPayload ?? false,
                numberFormat: c.numberFormat,
                dateFormat: c.dateFormat,
            })),
            defaultSort: dto.defaultSort ?? null,
            write: dto.write
                ? {
                      scheduled: dto.write.scheduled,
                      editable: dto.write.editable,
                      creatable: dto.write.creatable,
                      deleteEnabled: dto.write.deleteEnabled,
                      showSiiStatus: dto.write.showSiiStatus,
                      connections: dto.write.connections,
                      batch: dto.write.batch,
                  }
                : null,
            retentionDays: dto.retentionDays ?? null,
            allowBulkDelete: dto.allowBulkDelete ?? false,
        };
    }
}

/** Aplana los errores anidados de class-validator a `ruta: mensaje`. */
function flattenValidationErrors(errors: ValidationError[], parent = ''): string[] {
    return errors.flatMap((e) => {
        const path = parent ? `${parent}.${e.property}` : e.property;
        const own = Object.values(e.constraints ?? {}).map((m) => `${path}: ${m}`);
        return [...own, ...flattenValidationErrors(e.children ?? [], path)];
    });
}
