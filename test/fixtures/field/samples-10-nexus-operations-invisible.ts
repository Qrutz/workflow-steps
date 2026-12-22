import * as wf from '@temporalio/workflow';

declare const helloService: any;

export async function echoCaller(message: string): Promise<string> {
  const nexus = wf.createNexusServiceClient({ service: helloService, endpoint: 'ep' });
  return await nexus.executeOperation('echo', { message }, { scheduleToCloseTimeout: '10s' });
}

export async function startThenWait(name: string): Promise<string> {
  const nexus = wf.createNexusServiceClient({ service: helloService, endpoint: 'ep' });
  const handle = await nexus.startOperation('hello', { name }, { scheduleToCloseTimeout: '60s' });
  return await handle.result();
}
