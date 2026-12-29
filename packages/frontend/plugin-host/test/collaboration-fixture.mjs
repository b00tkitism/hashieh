import { BehaviorSubject, Subject } from 'rxjs';

import { app, openWorkspace } from './documents-fixture.mjs';

export const capabilities = [
  'access.read',
  'members.read',
  'workspace.write',
  'docs.delete',
];

export async function collaboration(
  t,
  {
    cloud = true,
    personal = false,
    review = async () => false,
    manifest = { capabilities },
    ...options
  } = {}
) {
  const account$ = new (personal ? app.LiveData : BehaviorSubject)({
    id: 'alice',
    label: 'Alice',
  });
  const calls = [];
  const events = new Map();
  const topic = name => {
    if (!events.has(name)) events.set(name, new Subject());
    return events.get(name);
  };
  const server = {
    baseUrl: 'https://sharing.example.test',
    account$,
    scope: { get: () => ({ session: { account$ } }) },
    access: {
      role: 'Owner',
      team: true,
      permissions: {
        Workspace_Read: true,
        ...(personal
          ? {
              Workspace_Sync: true,
              Workspace_Organize_Read: true,
              Workspace_Properties_Read: true,
              Workspace_Properties_Update: true,
            }
          : {}),
        Workspace_Users_Read: true,
        Workspace_Users_Manage: true,
      },
    },
    policy: {
      enableSharing: true,
      enableAi: false,
      enableUrlPreview: true,
      enableDocEmbedding: true,
    },
    members: [],
    realtime: {
      async request(name, input, { signal }) {
        calls.push({ name, input, signal });
        await server.before?.(name, input);
        const audience = {
          accountId: server.actor ?? 'alice',
          workspaceId: input.workspaceId,
          ...server.responseScope?.(name),
        };
        if (name === 'workspace.documents.page' && server.catalog)
          return server.catalog(input, audience);
        if (name === 'workspace.people.get' && server.people)
          return server.people(input, audience);
        if (name.startsWith('workspace.invitation.') && server.invites)
          return server.invites(name, input, audience);
        if (name.startsWith('inbox.') && server.inbox)
          return server.inbox(name, input, audience);
        if (name.startsWith('mention.') && server.mention)
          return server.mention(name, input, audience);
        if (name.startsWith('doc.history.') && server.history)
          return server.history(name, input, audience);
        if (name.startsWith('doc.public-link') && server.links)
          return server.links(name, input, audience);
        if (
          (name.startsWith('doc.grant.') || name === 'doc.access.list') &&
          server.grants
        )
          return server.grants(name, input, audience);
        switch (name) {
          case 'doc.trash.review':
            return { review: server.review, sharedTitle: server.sharedTitle };
          case 'workspace.config.get':
            return { ...audience, config: server.policy };
          case 'workspace.access.get':
            return { ...audience, access: server.access };
          case 'workspace.member-roles.get': {
            const accepted = server.members.filter(
              member => member.status === 'Accepted'
            );
            return {
              ...audience,
              members: accepted.slice(input.skip, input.skip + input.take),
              hasMore: input.skip + input.take < accepted.length,
            };
          }
          default:
            throw new Error('Unexpected request: ' + name);
        }
      },
      subscribe: name => topic(name),
    },
  };
  const space = await openWorkspace(t, {
    manifest: { sdkVersion: '1.1.0', ...manifest },
    hostOptions: { confirmChange: review },
    configure(framework) {
      if (cloud) {
        framework.override(app.DefaultServerService, { server });
        framework
          .scope(app.WorkspaceScope)
          .override(app.WorkspaceServerService, {
            server,
            server$: new BehaviorSubject(server),
          });
      }
    },
    ...options,
  });
  if (cloud)
    Object.defineProperty(space.workspace, 'flavour', {
      value: 'affine-cloud',
    });
  if (cloud && personal) {
    const meta = { ...space.workspace.meta, flavour: 'affine-cloud' };
    Object.defineProperty(space.workspace, 'meta', { value: meta });
    const extra = space.pool.put(
      app.workspaceMetadataKey(meta),
      space.workspace
    );
    t.after(() => extra.release());
  }
  space.host.binding.organisation = app.organisationServices();
  return { ...space, server, calls, topic };
}

export const member = (id, role = 'Collaborator', status = 'Accepted') => ({
  id,
  role,
  permission: role,
  status,
  name: id + '@private.test',
  avatarUrl: null,
  inviteId: 'private',
  email: 'sensitive@example.test',
});
