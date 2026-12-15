import { BadRequestException, Body, Controller, Delete, Get, Param, Post, Put, Query, UnprocessableEntityException, UseGuards } from '@nestjs/common';
import { MgmtTokenGuard } from '../core/auth/mgmt-token.guard';
import { TableTemplatesService, type BulkImportResult, type BulkOnExisting } from './table-templates.service';
import { SourceConnectionsService } from '../connections/source-connections.service';
import { describeHttpFailure, extractAnnouncedTables } from '../connections/source-http.client';
import { UpsertTableTemplateDto } from './dto/upsert-table-template.dto';
import { TableTemplate } from './entities/table-template.entity';

/** Runtime CRUD for the JSON table templates exposed by this satellite. */
@Controller('v1/tables')
@UseGuards(MgmtTokenGuard)
export class TableTemplatesController {
  constructor(
    private readonly templates: TableTemplatesService,
    private readonly connections: SourceConnectionsService,
  ) {}

  @Get()
  list(): Promise<TableTemplate[]> {
    return this.templates.findAll();
  }

  /**
   * Alta múltiple: body = array de plantillas (o `{ tables: [...] }`), mismo formato
   * que `POST /v1/tables`. `?onExisting=update` sobrescribe las que ya existen; por
   * defecto se saltan.
   */
  @Post('bulk')
  bulk(@Body() body: unknown, @Query('onExisting') onExisting?: string): Promise<BulkImportResult> {
    const items = extractAnnouncedTables(body);
    if (!items) throw new BadRequestException('Se esperaba un array de plantillas (o { tables: [...] })');
    return this.templates.bulkImport(items, parseOnExisting(onExisting));
  }

  /**
   * Handshake con aeat-connector (registra nuestra callbackUrl + secreto) y alta de
   * las tablas que devuelve. El front lo lanza al crear la conexión y desde
   * Tablas → Importar → Desde conexión si aquel intento falló.
   */
  @Post('import-from-connection/:connectionId')
  async importFromConnection(@Param('connectionId') connectionId: string, @Query('onExisting') onExisting?: string): Promise<BulkImportResult> {
    const policy = parseOnExisting(onExisting);
    const { status, statusText, data } = await this.connections.registerWithVendor(connectionId);
    if (status < 200 || status >= 300) {
      throw new UnprocessableEntityException(`El handshake falló: ${describeHttpFailure(status, statusText, data)}`);
    }
    const items = extractAnnouncedTables(data);
    if (!items) throw new UnprocessableEntityException('Handshake registrado, pero la respuesta no trae tablas');
    return this.templates.bulkImport(items, policy);
  }

  @Get(':key')
  get(@Param('key') key: string): Promise<TableTemplate> {
    return this.templates.getByKey(key);
  }

  @Post()
  create(@Body() dto: UpsertTableTemplateDto): Promise<TableTemplate> {
    return this.templates.create(dto);
  }

  @Put(':key')
  update(@Param('key') key: string, @Body() dto: UpsertTableTemplateDto): Promise<TableTemplate> {
    return this.templates.update(key, dto);
  }

  @Delete(':key')
  remove(@Param('key') key: string): Promise<{ ok: true }> {
    return this.templates.remove(key);
  }
}

function parseOnExisting(v: string | undefined): BulkOnExisting {
  if (v === undefined || v === '' || v === 'skip') return 'skip';
  if (v === 'update') return 'update';
  throw new BadRequestException('onExisting debe ser "skip" o "update"');
}
