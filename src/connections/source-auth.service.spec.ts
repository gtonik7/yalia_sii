import { SourceAuthService } from './source-auth.service';
import type { ResolvedSourceConnection } from './source-connections.service';

const conn = (token: string) => ({ credentials: { token } }) as ResolvedSourceConnection;
const auth = new SourceAuthService();

describe('SourceAuthService.applyAuth', () => {
  it.each([
    ['abc123', 'Bearer abc123'],
    ['  abc123\n', 'Bearer abc123'],
    ['Bearer abc123', 'Bearer abc123'],
    ['bearer   abc123', 'Bearer abc123'],
  ])('token %j → %s', async (token, expected) => {
    const cfg = await auth.applyAuth(conn(token), { headers: { Accept: '*/*' } });
    expect(cfg.headers).toEqual({ Accept: '*/*', Authorization: expected });
  });
});
