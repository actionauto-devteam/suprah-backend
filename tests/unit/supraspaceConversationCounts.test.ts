import fs from 'fs';
import path from 'path';
import vm from 'vm';
import ts from 'typescript';

const source = fs.readFileSync(path.join(__dirname, '../../src/controllers/supraspace.controller.ts'), 'utf8');
const ast = ts.createSourceFile('controller.ts', source, ts.ScriptTarget.Latest, true);

function statementFor(name: string) {
  const statement = ast.statements.find(node => ts.isVariableStatement(node)
    && node.declarationList.declarations.some(declaration => declaration.name.getText(ast) === name));
  if (!statement) throw new Error(`Missing ${name}`);
  return statement.getText(ast);
}

function loadGetConversations(dependencies: Record<string, unknown>) {
  const code = [statementFor('SUPRASPACE_COUNT_MAX_TIME_MS'), statementFor('getConversations'), 'globalThis.handler = getConversations;'].join('\n');
  const compiled = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const sandbox: any = {
    process: { env: {} },
    asyncHandler: (fn: unknown) => fn,
    ApiResponse: class { constructor(public statusCode: number, public data: unknown, public message: string) {} },
    mongoose: { Types: { ObjectId: { isValid: () => false } } },
    recomputeConversationLastMessage: jest.fn(),
    withFreshAvatar: async (conversation: unknown) => conversation,
    withMemberNicknames: (conversation: unknown) => conversation,
    getConversationLeftAt: () => null,
    signAttachments: async (message: unknown) => message,
    omitMemberSettings: (conversation: unknown) => conversation,
    userCanToggleGrok: async () => false,
    getConversationNotificationPref: () => 'all',
    idIn: () => false,
    mentionContentQueryForUser: () => [{ content: /@tester/i }],
    mentionGroupContentQueries: () => [],
    loadMentionGroupsForMember: async () => [],
    ...dependencies,
  };
  vm.runInNewContext(compiled, sandbox);
  return sandbox.handler;
}

const id = (value: string) => ({ toString: () => value });

function conversationModel(conversation: any) {
  return {
    find: jest.fn((query: any) => {
      if (query.lastReaction) return { select: () => ({ populate: () => ({ lean: async () => [] }) }) };
      const chain: any = { populate: () => chain, sort: () => chain, skip: () => chain, limit: () => chain, lean: async () => [conversation] };
      return chain;
    }),
    findOne: jest.fn(),
  };
}

function aggregateModel(rowsFor: (match: any) => any[] | Error) {
  const calls: Array<{ match: any; read?: string; options?: any }> = [];
  const aggregate = jest.fn((pipeline: any[]) => {
    const call: { match: any; read?: string; options?: any } = { match: pipeline[0].$match };
    calls.push(call);
    const chain: any = {
      read: (preference: string) => { call.read = preference; return chain; },
      option: (options: any) => { call.options = options; return chain; },
      then: (resolve: any, reject: any) => {
        const rows = rowsFor(call.match);
        return (rows instanceof Error ? Promise.reject(rows) : Promise.resolve(rows)).then(resolve, reject);
      },
    };
    return chain;
  });
  return { aggregate, calls };
}

function countModel(valueFor: (filter: any) => number | Error) {
  const calls: Array<{ filter: any; read?: string; maxTimeMS?: number }> = [];
  const countDocuments = jest.fn((filter: any) => {
    const call: { filter: any; read?: string; maxTimeMS?: number } = { filter };
    calls.push(call);
    const chain: any = {
      read: (preference: string) => { call.read = preference; return chain; },
      maxTimeMS: (ms: number) => { call.maxTimeMS = ms; return chain; },
      then: (resolve: any, reject: any) => {
        const value = valueFor(call.filter);
        return (value instanceof Error ? Promise.reject(value) : Promise.resolve(value)).then(resolve, reject);
      },
    };
    return chain;
  });
  return { countDocuments, calls };
}

async function run(handler: any) {
  let response: any;
  await handler(
    { crmUser: { _id: id('user-1'), fullName: 'Tester', username: 'tester' }, query: {} },
    { json: (value: unknown) => { response = value; } },
  );
  return response;
}

describe('SupraSpace conversation list counts', () => {
  it('runs only the unread counts on secondaries with a time limit', async () => {
    const conversation = { _id: id('conv-1'), members: [], lastMessage: { isDeleted: false, scheduledStatus: 'sent' }, lastMessageAt: new Date('2026-12-16T15:00:00Z') };
    const { aggregate, calls } = aggregateModel(match => [{ _id: id('conv-1'), count: match.$or ? 2 : 5 }]);
    const handler = loadGetConversations({
      SupraSpaceConversation: conversationModel(conversation),
      SupraSpaceMessage: { aggregate, countDocuments: jest.fn() },
      logger: { warn: jest.fn() },
    });

    const response = await run(handler);

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.read).toBe('secondaryPreferred');
      expect(call.options).toEqual({ maxTimeMS: 5000 });
      expect(call.match.readBy).toBeDefined();
    }
    expect(response.data[0]).toMatchObject({ unreadCount: 5, unreadMentionCount: 2, mentionCount: 2 });
  });

  it('still returns the conversation list when the counts run out of time', async () => {
    const conversation = { _id: id('conv-1'), members: [], lastMessage: { isDeleted: false, scheduledStatus: 'sent' }, lastMessageAt: new Date('2026-12-16T15:00:00Z') };
    const { aggregate } = aggregateModel(() => Object.assign(new Error('operation exceeded time limit'), { code: 50 }));
    const warn = jest.fn();
    const handler = loadGetConversations({
      SupraSpaceConversation: conversationModel(conversation),
      SupraSpaceMessage: { aggregate, countDocuments: jest.fn() },
      logger: { warn },
    });

    const response = await run(handler);

    expect(response.data).toHaveLength(1);
    expect(response.data[0]).toMatchObject({ unreadCount: 0, unreadMentionCount: 0, mentionCount: 0 });
    expect(warn).toHaveBeenCalled();
  });

  it('uses limited secondary counts for cleared chats and falls back to zero', async () => {
    const conversation = {
      _id: id('conv-1'),
      members: [],
      lastMessage: { isDeleted: false, scheduledStatus: 'sent' },
      lastMessageAt: new Date('2026-12-16T15:00:00Z'),
      clearedAt: { 'user-1': '2026-12-16T14:00:00Z' },
    };
    const { aggregate } = aggregateModel(() => []);
    const { countDocuments, calls } = countModel(filter => (filter.$or ? new Error('operation exceeded time limit') : 4));
    const handler = loadGetConversations({
      SupraSpaceConversation: conversationModel(conversation),
      SupraSpaceMessage: { aggregate, countDocuments },
      logger: { warn: jest.fn() },
    });

    const response = await run(handler);

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.read).toBe('secondaryPreferred');
      expect(call.maxTimeMS).toBe(5000);
      expect(call.filter.readBy).toBeDefined();
    }
    expect(response.data[0]).toMatchObject({ unreadCount: 4, unreadMentionCount: 0, mentionCount: 0 });
  });

  it('still returns the conversation list when the Grok permission check throws', async () => {
    const conversation = { _id: id('conv-1'), members: [], lastMessage: { isDeleted: false, scheduledStatus: 'sent' }, lastMessageAt: new Date('2026-12-16T15:00:00Z') };
    const { aggregate } = aggregateModel(() => []);
    const warn = jest.fn();
    const handler = loadGetConversations({
      SupraSpaceConversation: conversationModel(conversation),
      SupraSpaceMessage: { aggregate, countDocuments: jest.fn() },
      logger: { warn },
      userCanToggleGrok: async () => {
        throw new Error('grok permission lookup failed');
      },
    });

    const response = await run(handler);

    expect(response.data).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
  });
});
