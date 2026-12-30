// Only the explicitly disposable split-role QA profile may launch a child.
// Run this before the gateway's usual database initialization as well as in
// each child. Never include a connection string in an assertion or IPC reply.
export function checkJobRecoveryEnvironment(role: 'sync' | 'worker') {
  const vars = process.env;
  const refusal = () => new Error('Use the isolated split worker QA profile');
  if (
    vars.NODE_ENV !== 'test' ||
    vars.QA_DISPOSABLE !== '1' ||
    vars.QA_SPLIT_JOB_RECOVERY !== '1' ||
    vars.SERVER_FLAVOR !== role
  )
    throw refusal();
  if (!vars.DATABASE_URL || !URL.canParse(vars.DATABASE_URL)) throw refusal();
  const pg = new URL(vars.DATABASE_URL);
  // A separate, explicitly selected loopback profile keeps the synthetic
  // chain fixture isolated from the original split worker test database.
  const chain = vars.QA_RECORD_CHAIN_RECOVERY === '1';
  const database = chain ? '/resources' : '/affine';
  const redisPort = chain ? '28737' : '28732';
  if (
    !['postgres:', 'postgresql:'].includes(pg.protocol) ||
    pg.hostname !== '127.0.0.1' ||
    pg.port !== '28731' ||
    pg.pathname !== database ||
    pg.hash ||
    Array.from(pg.searchParams).some(
      ([key, value]) =>
        !(key === 'schema' && value === 'public') &&
        !(key === 'connection_limit' && /^[1-9]\d?$/.test(value))
    )
  )
    throw refusal();

  const {
    REDIS_SERVER_URL: url,
    REDIS_SERVER_HOST: host,
    REDIS_SERVER_PORT: port,
  } = vars;
  if (url) {
    if (!URL.canParse(url)) throw refusal();
    const redis = new URL(url);
    if (
      redis.protocol !== 'redis:' ||
      redis.hostname !== '127.0.0.1' ||
      redis.port !== redisPort ||
      redis.search ||
      redis.hash ||
      !/^\/?\d*$/.test(redis.pathname)
    )
      throw refusal();
  }
  if (
    ((!url || host !== undefined) && host !== '127.0.0.1') ||
    ((!url || port !== undefined) && port !== redisPort)
  )
    throw refusal();
}
