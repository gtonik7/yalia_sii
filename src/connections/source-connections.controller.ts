import { Body, Controller, Delete, Get, Param, Post, Put, UseGuards } from '@nestjs/common';
import { MgmtTokenGuard } from '../core/auth/mgmt-token.guard';
import { SourceConnectionsService } from './source-connections.service';
import { describeHttpFailure, extractAnnouncedTables } from './source-http.client';
import { UpsertSourceConnectionDto } from './dto/upsert-source-connection.dto';

@UseGuards(MgmtTokenGuard)
@Controller('connections')
export class SourceConnectionsController {
  constructor(
    private readonly service: SourceConnectionsService,
  ) {}

  @Get()
  list() {
    return this.service.list();
  }

  @Get(':id')
  async get(@Param('id') id: string) {
    const conn = await this.service.findById(id);
    const { credentialsEncrypted, id: connId, ...rest } = conn;
    return { _id: connId, ...rest };
  }

  @Post()
  create(@Body() dto: UpsertSourceConnectionDto) {
    return this.service.create(dto);
  }

  @Put(':id')
  update(@Param('id') id: string, @Body() dto: UpsertSourceConnectionDto) {
    return this.service.update(id, dto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.service.remove(id);
  }

  /** The URL + plaintext secret for this connection's SII-result callback, to hand to the external system. */
  @Get(':id/sii-callback')
  getSiiCallback(@Param('id') id: string) {
    return this.service.getCallbackInfo(id);
  }

  /**
   * Rotate the callback secret — the old one stops verifying immediately — and
   * re-register it with the vendor, or its callbacks would stop verifying too.
   */
  @Post(':id/sii-callback/rotate')
  async rotateSiiCallback(@Param('id') id: string) {
    const info = await this.service.rotateCallbackSecret(id);
    try {
      const { status, statusText, data } = await this.service.registerWithVendor(id);
      if (status >= 200 && status < 300) return { ...info, registered: true };
      return { ...info, registered: false, registerError: describeHttpFailure(status, statusText, data) };
    } catch (err) {
      return { ...info, registered: false, registerError: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * Prueba de conexión = el handshake de aeat-connector (`POST /handshake`, ver
   * HANDSHAKE.md): comprueba URL y token y, de paso, re-registra callbackUrl y
   * secreto (idempotente). Si la respuesta trae tablas se informa cuántas.
   */
  @Post(':id/test')
  async test(@Param('id') id: string) {
    try {
      const { status, statusText, data } = await this.service.registerWithVendor(id);
      if (status >= 200 && status < 300) {
        // Si la respuesta anuncia tablas, se informa cuántas para que la UI ofrezca importarlas.
        const tables = extractAnnouncedTables(data);
        return { success: true, message: `OK — ${status} ${statusText}`, ...(tables ? { tablesAvailable: tables.length } : {}) };
      }
      return { success: false, message: `El sistema respondió ${describeHttpFailure(status, statusText, data)}` };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false, message };
    }
  }
}
