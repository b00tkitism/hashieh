import { Test } from '@nestjs/testing';
import test from 'ava';

import { createTestRuntimeConfig } from '../../../__tests__/utils/runtime-config';
import { buildAppModule } from '../../../app.module';
import { getDefaultConfig } from '../../../base/config/register';
import { Env, Flavor } from '../../../env';
import { ServerConfigHandle } from '../../../native';
import { ExtensionMaintenance, ExtensionWorkerModule } from '../worker';

test('extension maintenance is registered once in a combined server or worker and never on an API-only or renderer role', t => {
  for (const flavor of [
    Flavor.AllInOne,
    Flavor.Worker,
    Flavor.Front,
    Flavor.Sync,
    Flavor.Graphql,
    Flavor.Renderer,
  ]) {
    const environment = new Env();
    environment.FLAVOR = flavor;
    const { imports } = buildAppModule(environment);
    t.is(
      imports?.filter(dep => dep === ExtensionWorkerModule).length,
      [Flavor.AllInOne, Flavor.Worker].includes(flavor) ? 1 : 0,
      flavor
    );
  }
});
test('extension maintenance starts in a split worker with only the native server dependencies', async t => {
  const environment = new Env();
  environment.FLAVOR = Flavor.Worker;
  // createTestingApp installs HTTP authentication and GraphQL even for
  // worker-only processes. Compile the exact worker module without those.
  const config = getDefaultConfig();
  const runtime = await createTestRuntimeConfig(
    config.db.datasourceUrl,
    config.indexer
  );
  t.teardown(() => runtime.cleanup());
  const app = await Test.createTestingModule({
    imports: [buildAppModule(environment)],
  })
    .overrideProvider(ServerConfigHandle)
    .useValue(new ServerConfigHandle(runtime.configPath))
    .compile();
  t.teardown(() => app.close());
  await app.init();
  t.true((await app.get(ExtensionMaintenance).sweep()) >= 0);
});
