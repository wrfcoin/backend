import { createHash } from 'node:crypto';
import {
  validateJwtSecret,
  WEAK_PREFIXES,
  MIN_SECRET_LENGTH,
} from '../server/utils/jwtSecretValidation';

const STRONG_SECRET = 'a'.repeat(MIN_SECRET_LENGTH); // exactly 32 chars, no weak prefix

function makeEnv(overrides: Partial<NodeJS.ProcessEnv> = {}): NodeJS.ProcessEnv {
  return { NODE_ENV: 'development', ...overrides };
}

function makeLogger() {
  return { warn: jest.fn() };
}

// ─── accept-strong ────────────────────────────────────────────────────────────

describe('validateJwtSecret — strong secret', () => {
  it('accepts a secret of exactly MIN_SECRET_LENGTH with no weak prefix', () => {
    const logger = makeLogger();
    expect(() =>
      validateJwtSecret(logger, makeEnv({ JWT_SECRET: STRONG_SECRET }))
    ).not.toThrow();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('accepts a secret longer than MIN_SECRET_LENGTH', () => {
    const logger = makeLogger();
    const longSecret = 'x'.repeat(64);
    expect(() =>
      validateJwtSecret(logger, makeEnv({ JWT_SECRET: longSecret }))
    ).not.toThrow();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('accepts a strong secret in production without throwing', () => {
    const logger = makeLogger();
    expect(() =>
      validateJwtSecret(
        logger,
        makeEnv({ JWT_SECRET: STRONG_SECRET, NODE_ENV: 'production' })
      )
    ).not.toThrow();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

// ─── reject weak prefix variants ─────────────────────────────────────────────

describe('validateJwtSecret — weak prefix rejection (development)', () => {
  const suffix = 'a'.repeat(MIN_SECRET_LENGTH); // ensure length ≥ 32

  for (const prefix of WEAK_PREFIXES) {
    it(`warns in dev when secret starts with "${prefix}"`, () => {
      const logger = makeLogger();
      validateJwtSecret(
        logger,
        makeEnv({ JWT_SECRET: `${prefix}${suffix}` })
      );
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('JWT_SECRET is weak')
      );
    });

    it(`throws in production when secret starts with "${prefix}"`, () => {
      const logger = makeLogger();
      expect(() =>
        validateJwtSecret(
          logger,
          makeEnv({ JWT_SECRET: `${prefix}${suffix}`, NODE_ENV: 'production' })
        )
      ).toThrow(/JWT_SECRET is weak/);
    });
  }
});

describe('validateJwtSecret — weak prefix case-insensitivity', () => {
  it('rejects upper-case variant of weak prefix in dev', () => {
    const logger = makeLogger();
    validateJwtSecret(
      logger,
      makeEnv({ JWT_SECRET: `TEST${'a'.repeat(MIN_SECRET_LENGTH)}` })
    );
    expect(logger.warn).toHaveBeenCalled();
  });
});

// ─── random hex may begin with any digits ────────────────────────────────────

describe('validateJwtSecret — hex secrets in production', () => {
  // 125 hex digits; with a three-digit start it is as long as `openssl rand -hex 64`.
  const digits = createHash('sha512').update('fixed test sample').digest('hex').slice(0, 125);
  const check = (secret: string) => {
    const logger = makeLogger();
    validateJwtSecret(logger, makeEnv({ JWT_SECRET: secret, NODE_ENV: 'production' }));
    expect(logger.warn).not.toHaveBeenCalled();
  };

  it.each(['123', 'abc', 'ABC'])('accepts a 128-digit hex secret that begins with %s', start => {
    expect(() => check(`${start}${digits}`)).not.toThrow();
  });

  it('accepts 64 digits and refuses 63 after a weak start', () => {
    expect(() => check(`123${digits.slice(0, 61)}`)).not.toThrow();
    expect(() => check(`123${digits.slice(0, 60)}`)).toThrow(/JWT_SECRET is weak/);
  });

  it('accepts 8 different digits and refuses 7 after a weak start', () => {
    expect(() => check(`${'12345678'.repeat(7)}87654321`)).not.toThrow();
    expect(() => check(`${'1234567'.repeat(9)}7654321`)).toThrow(/JWT_SECRET is weak/);
  });

  it.each([
    ['"123" repeated to 64 digits', '123'.repeat(22).slice(0, 64)],
    ['"12345678" eight times', '12345678'.repeat(8)],
    ['one block repeated and cut off', '123456789abcdef0'.repeat(9).slice(0, 137)],
    ['a 32-digit block twice', `123${digits.slice(0, 29)}`.repeat(2)],
    ['a repeated block in mixed case', '123abcDEF0123ABCdef0'.repeat(4)],
    ['"test" and hex digits', `test${digits}`],
    ['a weak start and one character that is not hex', `123${digits}g`],
    ['a weak start and a line break at the end', `123${digits}\n`],
    ['a short hex secret', digits.slice(0, MIN_SECRET_LENGTH - 1)],
  ])('refuses %s', (_name, secret) => {
    expect(() => check(secret)).toThrow(/JWT_SECRET is weak/);
  });

  it('refuses an empty secret', () => {
    expect(() => check('')).toThrow('JWT_SECRET is required in production');
  });
});

// ─── reject too-short ─────────────────────────────────────────────────────────

describe('validateJwtSecret — too-short secret', () => {
  it('warns in dev when secret is shorter than MIN_SECRET_LENGTH', () => {
    const logger = makeLogger();
    const shortSecret = 'z'.repeat(MIN_SECRET_LENGTH - 1);
    validateJwtSecret(logger, makeEnv({ JWT_SECRET: shortSecret }));
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('JWT_SECRET is weak')
    );
  });

  it('throws in production when secret is too short', () => {
    const logger = makeLogger();
    const shortSecret = 'z'.repeat(MIN_SECRET_LENGTH - 1);
    expect(() =>
      validateJwtSecret(
        logger,
        makeEnv({ JWT_SECRET: shortSecret, NODE_ENV: 'production' })
      )
    ).toThrow(/JWT_SECRET is weak/);
  });

  it('warns for a single-char secret in dev', () => {
    const logger = makeLogger();
    validateJwtSecret(logger, makeEnv({ JWT_SECRET: 'x' }));
    expect(logger.warn).toHaveBeenCalled();
  });
});

// ─── reject missing in production ────────────────────────────────────────────

describe('validateJwtSecret — missing JWT_SECRET', () => {
  it('warns in dev when JWT_SECRET is absent', () => {
    const logger = makeLogger();
    validateJwtSecret(logger, makeEnv({ JWT_SECRET: undefined }));
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('JWT_SECRET is not set')
    );
  });

  it('throws in production when JWT_SECRET is absent', () => {
    const logger = makeLogger();
    expect(() =>
      validateJwtSecret(
        logger,
        makeEnv({ JWT_SECRET: undefined, NODE_ENV: 'production' })
      )
    ).toThrow('JWT_SECRET is required in production');
  });

  it('treats empty string as absent and warns in dev', () => {
    // empty string is falsy — same code path as undefined
    const logger = makeLogger();
    validateJwtSecret(logger, makeEnv({ JWT_SECRET: '' }));
    expect(logger.warn).toHaveBeenCalled();
  });
});

// ─── fail-closed in testnet/staging (untrusted-user environments) ────────────

describe('validateJwtSecret — testnet/staging fail-closed', () => {
  for (const env of ['testnet', 'staging']) {
    it(`throws in ${env} when JWT_SECRET is absent`, () => {
      const logger = makeLogger();
      expect(() =>
        validateJwtSecret(
          logger,
          makeEnv({ JWT_SECRET: undefined, NODE_ENV: env })
        )
      ).toThrow(`JWT_SECRET is required in ${env}`);
    });

    it(`throws in ${env} when JWT_SECRET is weak`, () => {
      const logger = makeLogger();
      const weak = `test${'a'.repeat(MIN_SECRET_LENGTH)}`;
      expect(() =>
        validateJwtSecret(logger, makeEnv({ JWT_SECRET: weak, NODE_ENV: env }))
      ).toThrow(/JWT_SECRET is weak/);
    });

    it(`throws in ${env} when JWT_SECRET is too short`, () => {
      const logger = makeLogger();
      const shortSecret = 'z'.repeat(MIN_SECRET_LENGTH - 1);
      expect(() =>
        validateJwtSecret(
          logger,
          makeEnv({ JWT_SECRET: shortSecret, NODE_ENV: env })
        )
      ).toThrow(/JWT_SECRET is weak/);
    });

    it(`accepts a strong secret in ${env}`, () => {
      const logger = makeLogger();
      expect(() =>
        validateJwtSecret(
          logger,
          makeEnv({ JWT_SECRET: STRONG_SECRET, NODE_ENV: env })
        )
      ).not.toThrow();
      expect(logger.warn).not.toHaveBeenCalled();
    });
  }
});
