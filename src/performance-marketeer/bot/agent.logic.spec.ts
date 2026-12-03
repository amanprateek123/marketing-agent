import {
  asksToCheck,
  checkClickhouseSql,
  checkPipeline,
  imagePaths,
} from './agent.logic';

const OK = `SELECT path, count() AS n FROM openpanel.events
WHERE project_id = '91astro-website' AND created_at >= now() - INTERVAL 7 DAY
AND name = 'session_start' AND properties['__query.utm_content'] = '123' GROUP BY path`;

describe('checkClickhouseSql', () => {
  it('allows a bounded read of events', () => {
    expect(checkClickhouseSql(OK)).toBeNull();
    expect(
      checkClickhouseSql(
        `WITH s AS (SELECT device_id FROM openpanel.events WHERE project_id='91astro-website' AND created_at > today()-3) SELECT count() FROM s`,
      ),
    ).toBeNull();
  });

  it('blocks writes, other tables, unbounded scans and personal data', () => {
    expect(checkClickhouseSql('DROP TABLE openpanel.events')).toMatch(/SELECT/);
    expect(checkClickhouseSql(`${OK}; DROP TABLE x`)).toMatch(/one statement/);
    expect(
      checkClickhouseSql(OK.replace('openpanel.events', 'openpanel.profiles')),
    ).toMatch(/not allowed/);
    expect(
      checkClickhouseSql(OK.replace("project_id = '91astro-website' AND ", '')),
    ).toMatch(/project_id/);
    expect(checkClickhouseSql(OK.replace(/created_at[^\n]*/, '1=1'))).toMatch(
      /created_at/,
    );
    expect(checkClickhouseSql(OK.replace('path, count()', '*'))).toMatch(
      /SELECT \*/,
    );
    expect(checkClickhouseSql(OK.replace('path,', 'ip,'))).toMatch(/personal/);
    expect(checkClickhouseSql(OK.replace('path,', 'properties,'))).toMatch(
      /single keys/,
    );
    expect(
      checkClickhouseSql(OK.replace('__query.utm_content', 'phone')),
    ).toMatch(/personal/);
    expect(checkClickhouseSql(`${OK} SETTINGS readonly=0`)).toMatch(/SETTINGS/);
    expect(
      checkClickhouseSql(
        OK.replace('FROM openpanel.events', "FROM url('http://x', CSV)"),
      ),
    ).not.toBeNull();
  });
});

describe('checkPipeline', () => {
  it('allows reads on synced collections only', () => {
    expect(
      checkPipeline('pm_orders', [
        { $match: { day: '2026-11-29' } },
        { $count: 'n' },
      ]),
    ).toBeNull();
    expect(checkPipeline('users', [{ $match: {} }])).toMatch(/one of/);
    expect(checkPipeline('pm_orders', [{ $merge: 'x' }])).toMatch(/\$merge/);
    expect(
      checkPipeline('pm_orders', [{ $match: { $expr: { $function: {} } } }]),
    ).toMatch(/\$function/);
    expect(checkPipeline('pm_orders', [])).toMatch(/non-empty/);
  });
});

it('asksToCheck flags fixes that hand checking back', () => {
  expect(
    asksToCheck(
      'Found:\nx\nFix:\n1. Check landing-page load.\nCouldn’t verify:\ny',
    ),
  ).toBe(true);
  expect(
    asksToCheck(
      'Found:\nchecked load: 7.8 s\nFix:\n1. Turn off Audience Network in ad set videos.',
    ),
  ).toBe(false);
  expect(asksToCheck('Answer: verify is fine here')).toBe(false);
});

it('imagePaths finds image files in a tool result', () => {
  expect(
    imagePaths({ images: ['/tmp/a.png', 'x'], deep: { p: '/tmp/b.jpg' } }),
  ).toEqual(['/tmp/a.png', '/tmp/b.jpg']);
});
