import mongoose from 'mongoose';

type ChallengeDoc = {
  challengeId: string;
  challenge: string;
  type: 'registration' | 'authentication';
  userId?: mongoose.Types.ObjectId;
  expiresAt: Date;
};

type PasskeyDoc = {
  _id: mongoose.Types.ObjectId;
  userId: mongoose.Types.ObjectId;
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[];
  deviceType: string;
  backedUp: boolean;
  name: string;
  createdAt: Date;
  lastUsedAt?: Date | null;
  save: () => Promise<PasskeyDoc>;
};

const challenges: ChallengeDoc[] = [];
const passkeys: PasskeyDoc[] = [];
const users = new Map<string, any>();

const idOf = (value: unknown) => String((value as { toString?: () => string })?.toString?.() ?? value ?? '');

function matchDoc(doc: Record<string, any>, query: Record<string, any>) {
  for (const [key, expected] of Object.entries(query)) {
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !(expected instanceof Date) && !(expected instanceof mongoose.Types.ObjectId)) {
      if ('$gt' in expected) {
        if (!(actual instanceof Date) || actual.getTime() <= expected.$gt.getTime()) return false;
        continue;
      }
    }
    if (idOf(actual) !== idOf(expected)) return false;
  }
  return true;
}

jest.mock('../../src/models/WebAuthnChallenge.model', () => ({
  __esModule: true,
  default: {
    create: jest.fn(async (input: ChallengeDoc) => {
      challenges.push({ ...input });
      return input;
    }),
    findOneAndDelete: jest.fn(async (query: Record<string, any>) => {
      const index = challenges.findIndex((doc) => matchDoc(doc, query));
      if (index < 0) return null;
      const [removed] = challenges.splice(index, 1);
      return removed;
    }),
  },
}));

jest.mock('../../src/models/UserPasskey.model', () => ({
  __esModule: true,
  default: {
    find: jest.fn((query: Record<string, any>) => {
      const found = passkeys.filter((doc) => matchDoc(doc, query));
      const chain: any = Promise.resolve(found);
      chain.select = () => chain;
      chain.sort = () => chain;
      return chain;
    }),
    findOne: jest.fn(async (query: Record<string, any>) => passkeys.find((doc) => matchDoc(doc, query)) || null),
    findOneAndDelete: jest.fn(async (query: Record<string, any>) => {
      const index = passkeys.findIndex((doc) => matchDoc(doc, query));
      if (index < 0) return null;
      const [removed] = passkeys.splice(index, 1);
      return removed;
    }),
    create: jest.fn(async (input: Record<string, any>) => {
      const doc: PasskeyDoc = {
        _id: new mongoose.Types.ObjectId(),
        userId: input.userId,
        credentialId: input.credentialId,
        publicKey: input.publicKey,
        counter: input.counter,
        transports: input.transports || [],
        deviceType: input.deviceType,
        backedUp: input.backedUp,
        name: input.name,
        createdAt: new Date(),
        lastUsedAt: input.lastUsedAt ?? null,
        save: async () => doc,
      };
      passkeys.push(doc);
      return doc;
    }),
  },
}));

jest.mock('../../src/models/User.model', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(async (query: Record<string, any>) => {
      return [...users.values()].find((user) => user.email === query.email) || null;
    }),
    findById: jest.fn(async (id: string) => users.get(idOf(id)) || null),
  },
}));

const generateRegistrationOptions = jest.fn();
const verifyRegistrationResponse = jest.fn();
const generateAuthenticationOptions = jest.fn();
const verifyAuthenticationResponse = jest.fn();

jest.mock('@simplewebauthn/server', () => ({
  generateRegistrationOptions: (...args: unknown[]) => generateRegistrationOptions(...args),
  verifyRegistrationResponse: (...args: unknown[]) => verifyRegistrationResponse(...args),
  generateAuthenticationOptions: (...args: unknown[]) => generateAuthenticationOptions(...args),
  verifyAuthenticationResponse: (...args: unknown[]) => verifyAuthenticationResponse(...args),
}));

const issueLoginSession = jest.fn();
jest.mock('../../src/services/auth.service', () => ({
  __esModule: true,
  default: {
    issueLoginSession: (...args: unknown[]) => issueLoginSession(...args),
  },
}));

import passkeyService from '../../src/services/passkey.service';

function makeUser() {
  const user = {
    _id: new mongoose.Types.ObjectId(),
    email: 'passkey@example.test',
    name: 'Passkey User',
    role: 'employee',
    isActive: true,
    organizationId: new mongoose.Types.ObjectId(),
  };
  users.set(idOf(user._id), user);
  return user;
}

describe('WebAuthn passkeys', () => {
  beforeEach(() => {
    challenges.splice(0, challenges.length);
    passkeys.splice(0, passkeys.length);
    users.clear();
    jest.clearAllMocks();
    generateRegistrationOptions.mockResolvedValue({
      challenge: 'reg-challenge',
      rp: { id: 'localhost', name: 'Suprah' },
    });
    generateAuthenticationOptions.mockResolvedValue({
      challenge: 'auth-challenge',
      rpId: 'localhost',
    });
  });

  it('returns registration options with a stored challenge and required resident key', async () => {
    const user = makeUser();
    const result = await passkeyService.registrationOptions(user as any);

    expect(result.challengeId).toBeTruthy();
    expect(result.options.challenge).toBe('reg-challenge');
    expect(challenges).toHaveLength(1);
    expect(challenges[0].type).toBe('registration');
    expect(generateRegistrationOptions).toHaveBeenCalledWith(expect.objectContaining({
      rpName: 'Suprah',
      authenticatorSelection: expect.objectContaining({
        residentKey: 'required',
        userVerification: 'required',
      }),
    }));
  });

  it('stores a verified passkey and lists it', async () => {
    const user = makeUser();
    const { challengeId } = await passkeyService.registrationOptions(user as any);
    const credentialId = Buffer.from('cred-1').toString('base64url');
    const publicKey = Buffer.from('public-key');

    verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credentialID: Buffer.from('cred-1'),
        credentialPublicKey: publicKey,
        counter: 0,
        credentialDeviceType: 'multiDevice',
        credentialBackedUp: true,
      },
    });

    const verified = await passkeyService.verifyRegistration(user as any, {
      challengeId,
      deviceName: 'MacBook Touch ID',
      response: {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: { clientDataJSON: 'x', attestationObject: 'y', transports: ['internal'] },
        clientExtensionResults: {},
      } as any,
    });

    expect(verified.passkey).toEqual(expect.objectContaining({
      id: credentialId,
      name: 'MacBook Touch ID',
      deviceType: 'multiDevice',
      backedUp: true,
    }));

    const listed = await passkeyService.list(user._id.toString());
    expect(listed.passkeys).toHaveLength(1);
    expect(listed.passkeys[0].name).toBe('MacBook Touch ID');
  });

  it('rejects registration when the challenge is missing or replayed', async () => {
    const user = makeUser();
    await expect(passkeyService.verifyRegistration(user as any, {
      challengeId: 'missing',
      response: { id: 'x' } as any,
    })).rejects.toMatchObject({ statusCode: 400 });

    const { challengeId } = await passkeyService.registrationOptions(user as any);
    verifyRegistrationResponse.mockResolvedValue({
      verified: true,
      registrationInfo: {
        credentialID: Buffer.from('cred-2'),
        credentialPublicKey: Buffer.from('pk'),
        counter: 0,
        credentialDeviceType: 'singleDevice',
        credentialBackedUp: false,
      },
    });
    await passkeyService.verifyRegistration(user as any, {
      challengeId,
      response: {
        id: 'cred',
        rawId: 'cred',
        type: 'public-key',
        response: { clientDataJSON: 'x', attestationObject: 'y' },
        clientExtensionResults: {},
      } as any,
    });
    await expect(passkeyService.verifyRegistration(user as any, {
      challengeId,
      response: { id: 'cred' } as any,
    })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('supports discoverable and email-scoped login options', async () => {
    const user = makeUser();
    passkeys.push({
      _id: new mongoose.Types.ObjectId(),
      userId: user._id,
      credentialId: Buffer.from('cred-login').toString('base64url'),
      publicKey: Buffer.from('pk').toString('base64url'),
      counter: 1,
      transports: ['internal'],
      deviceType: 'multiDevice',
      backedUp: true,
      name: 'Phone',
      createdAt: new Date(),
      save: async function save() { return this; },
    });

    const discoverable = await passkeyService.loginOptions();
    expect(discoverable.challengeId).toBeTruthy();
    expect(generateAuthenticationOptions).toHaveBeenCalledWith(expect.objectContaining({
      userVerification: 'required',
    }));
    expect(generateAuthenticationOptions.mock.calls[0][0].allowCredentials).toBeUndefined();

    const scoped = await passkeyService.loginOptions(user.email);
    expect(scoped.challengeId).toBeTruthy();
    expect(generateAuthenticationOptions.mock.calls[1][0].allowCredentials).toHaveLength(1);
  });

  it('verifies a passkey login, updates the counter, and issues a persistent session', async () => {
    const user = makeUser();
    const credentialId = Buffer.from('cred-login').toString('base64url');
    passkeys.push({
      _id: new mongoose.Types.ObjectId(),
      userId: user._id,
      credentialId,
      publicKey: Buffer.from('pk').toString('base64url'),
      counter: 1,
      transports: ['internal'],
      deviceType: 'multiDevice',
      backedUp: true,
      name: 'Phone',
      createdAt: new Date(),
      lastUsedAt: null,
      save: async function save() { return this; },
    });

    const { challengeId } = await passkeyService.loginOptions();
    verifyAuthenticationResponse.mockResolvedValue({
      verified: true,
      authenticationInfo: {
        newCounter: 2,
        credentialBackedUp: true,
        credentialDeviceType: 'multiDevice',
      },
    });
    issueLoginSession.mockResolvedValue({
      user,
      accessToken: 'access',
      refreshToken: 'refresh',
      familyId: new mongoose.Types.ObjectId(),
    });

    const result = await passkeyService.verifyLogin({
      challengeId,
      response: {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: 'x',
          authenticatorData: 'y',
          signature: 'z',
        },
        clientExtensionResults: {},
      } as any,
    });

    expect(result.accessToken).toBe('access');
    expect(passkeys[0].counter).toBe(2);
    expect(passkeys[0].lastUsedAt).toBeInstanceOf(Date);
    expect(issueLoginSession).toHaveBeenCalled();

    await expect(passkeyService.verifyLogin({
      challengeId,
      response: { id: credentialId } as any,
    })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('deletes a passkey that belongs to the signed-in user', async () => {
    const user = makeUser();
    const credentialId = Buffer.from('cred-del').toString('base64url');
    passkeys.push({
      _id: new mongoose.Types.ObjectId(),
      userId: user._id,
      credentialId,
      publicKey: 'pk',
      counter: 0,
      transports: [],
      deviceType: 'singleDevice',
      backedUp: false,
      name: 'Key',
      createdAt: new Date(),
      save: async function save() { return this; },
    });

    await expect(passkeyService.remove(user._id.toString(), credentialId)).resolves.toEqual({ success: true });
    expect(passkeys).toHaveLength(0);
    await expect(passkeyService.remove(user._id.toString(), credentialId)).rejects.toMatchObject({ statusCode: 404 });
  });
});
