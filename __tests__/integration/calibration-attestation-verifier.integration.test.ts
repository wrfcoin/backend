import fs from 'fs';
import path from 'path';
import { describe, test, expect, beforeEach } from '@jest/globals';

import {
  CalibrationAttestationVerifierService,
  InMemoryCalibrationAttestationArtifactResolver,
  CalibrationVerificationReasonCodes,
} from '../../server/services/calibration-attestation-verifier.js';

function loadFixture(fileName: string): unknown {
  const fixturePath = path.resolve(
    __dirname,
    '..',
    'fixtures',
    'calibration-attestations',
    fileName,
  );
  return JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
}

describe('Calibration attestation verifier integration (#435)', () => {
  const validCid =
    'ipfs:bafybeigdyrzt2w7m3u5kwf5m6u4w7j2g3ctj7hwv7xwm3pt6z4f6xv2f3e';
  const staleCid = 'arweave:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const revokedCid = 'arweave:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const clonedCid = 'arweave:ccccccccccccccccccccccccccccccccccccccccccc';

  const now = new Date('2026-02-28T12:00:00.000Z');
  const trustRoots = [
    {
      rootId: 'wrf-root-ca-1',
      subject: 'WRF Root CA',
      fingerprintSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: true,
    },
  ];
  const revokedCertificates = [
    {
      fingerprintSha256: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
      reason: 'key_compromise',
      revokedAt: '2026-02-10T00:00:00.000Z',
    },
  ];

  let app: CalibrationAttestationVerifierService;

  beforeEach(() => {
    const resolver = new InMemoryCalibrationAttestationArtifactResolver();
    resolver.registerFixture(validCid, loadFixture('valid-station-a.json'));
    resolver.registerFixture(staleCid, loadFixture('stale-station-a.json'));
    resolver.registerFixture(revokedCid, loadFixture('revoked-station-a.json'));
    resolver.registerFixture(clonedCid, loadFixture('cloned-station-b.json'));

    const verifierService = new CalibrationAttestationVerifierService({
      artifactResolver: resolver,
      trustRoots,
      revokedCertificates,
      now: () => new Date(now.toISOString()),
    });
    app = verifierService;
  });

  test('rejects the legacy ECDSA fixture with a SPECIFIC unsupported-algorithm reason', async () => {
    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-valid-1',
      stationId: 'station-a',
      calibrationAttestationCid: `ipfs://${validCid.replace('ipfs:', '')}`,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toEqual([
      CalibrationVerificationReasonCodes.UNSUPPORTED_ALG,
    ]);
    expect(res.canonicalCalibrationAttestationCid).toBe(validCid);
    expect(res.schemaVersion).toBe(
      'calibration_attestation_verifier_summary/v1',
    );
  });

  test('rejects stale artifact with explicit expiry reason code', async () => {
    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-stale-1',
      stationId: 'station-a',
      calibrationAttestationCid: staleCid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.ATTESTATION_EXPIRED,
    );
  });

  test('rejects revoked artifact with explicit revocation reason code', async () => {
    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-revoked-1',
      stationId: 'station-a',
      calibrationAttestationCid: revokedCid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.CERT_REVOKED,
    );
  });

  test('rejects cloned artifact reuse across stations', async () => {
    const first = await app.verifyCalibrationAttestation({
      commitId: 'commit-clone-first',
      stationId: 'station-a',
      calibrationAttestationCid: validCid,
    });

    expect(first.status).toBe('rejected');

    const second = await app.verifyCalibrationAttestation({
      commitId: 'commit-clone-second',
      stationId: 'station-b',
      calibrationAttestationCid: clonedCid,
    });

    expect(second.status).toBe('rejected');
    expect(second.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.UNSUPPORTED_ALG,
    );
  });

  test('the summary query returns normalized summaries with status filters', async () => {
    await app.verifyCalibrationAttestation({
      commitId: 'commit-indexer-ok',
      stationId: 'station-a',
      calibrationAttestationCid: validCid,
    });

    await app.verifyCalibrationAttestation({
      commitId: 'commit-indexer-stale',
      stationId: 'station-a',
      calibrationAttestationCid: staleCid,
    });

    expect(app.querySummaries({})).toHaveLength(2);

    const filtered = app.querySummaries({ status: 'rejected' });
    expect(filtered).toHaveLength(2);
    expect(filtered).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'rejected',
          reasonCodes: expect.arrayContaining([
            CalibrationVerificationReasonCodes.UNSUPPORTED_ALG,
          ]),
        }),
      ]),
    );
  });
});

describe('Comprehensive reason code coverage (#440)', () => {
  const now = new Date('2026-02-28T12:00:00.000Z');

  const trustRoots = [
    {
      rootId: 'wrf-root-ca-1',
      subject: 'WRF Root CA',
      fingerprintSha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      active: true,
    },
  ];

  function cloneValidArtifact(): any {
    return JSON.parse(JSON.stringify(loadFixture('valid-station-a.json')));
  }

  function makeApp(options: {
    fixtures?: Array<{ cid: string; artifact: unknown }>;
    trustRoots?: any[];
    artifactResolver?: any;
    revokedCertificates?: any[];
  } = {}): CalibrationAttestationVerifierService {
    const resolver = options.artifactResolver ?? new InMemoryCalibrationAttestationArtifactResolver();
    if (!options.artifactResolver && options.fixtures) {
      for (const fixture of options.fixtures) {
        (resolver as InMemoryCalibrationAttestationArtifactResolver).registerFixture(
          fixture.cid,
          fixture.artifact,
        );
      }
    }

    const verifierService = new CalibrationAttestationVerifierService({
      artifactResolver: resolver,
      trustRoots: options.trustRoots ?? trustRoots,
      revokedCertificates: options.revokedCertificates ?? [],
      now: () => new Date(now.toISOString()),
    });
    return verifierService;
  }

  // --- CID & Artifact Resolution ---

  test('rejects an arbitrary non-empty signature instead of treating it as verified', async () => {
    const artifact = cloneValidArtifact();
    artifact.signature.value = 'definitely-not-a-cryptographic-signature';
    const cid = 'arweave:mmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmmm';
    const app = makeApp({ fixtures: [{ cid, artifact }] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-signature-unverifiable',
      stationId: 'station-a',
      calibrationAttestationCid: cid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.UNSUPPORTED_ALG,
    );
    expect(res.status).not.toBe('verified');
  });

  test('rejects malformed CID with CAL_CID_INVALID', async () => {
    const app = makeApp({ fixtures: [] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-cid-invalid',
      stationId: 'station-a',
      calibrationAttestationCid: 'not-a-cid',
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.CID_INVALID,
    );
  });

  test('rejects missing artifact with CAL_ARTIFACT_NOT_FOUND', async () => {
    const app = makeApp({ fixtures: [] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-not-found',
      stationId: 'station-a',
      calibrationAttestationCid:
        'ipfs:bafybeigdyrzt2w7m3u5kwf5m6u4w7j2g3ctj7hwv7xwm3pt6z4f6xv2f3e',
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.ARTIFACT_NOT_FOUND,
    );
  });

  test('returns error status on artifact fetch exception with CAL_ARTIFACT_FETCH_ERROR', async () => {
    const throwingResolver = {
      async fetchByCanonicalCid(_canonicalCid: string): Promise<unknown | null> {
        throw new Error('network failure');
      },
    };
    const app = makeApp({ artifactResolver: throwingResolver });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-fetch-error',
      stationId: 'station-a',
      calibrationAttestationCid:
        'arweave:ddddddddddddddddddddddddddddddddddddddddddd',
    });

    expect(res.status).toBe('error');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.ARTIFACT_FETCH_ERROR,
    );
  });

  test('rejects artifact with wrong schema version with CAL_ARTIFACT_SCHEMA_INVALID', async () => {
    const wrongSchemaArtifact = { schemaVersion: 'wrong/v99', artifactId: 'x' };
    const cid = 'arweave:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
    const app = makeApp({ fixtures: [{ cid, artifact: wrongSchemaArtifact }] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-schema-invalid',
      stationId: 'station-a',
      calibrationAttestationCid: cid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.ARTIFACT_SCHEMA_INVALID,
    );
  });

  // --- Attestation & Station Validation ---

  test('rejects station mismatch with CAL_SUBJECT_STATION_MISMATCH', async () => {
    const validArtifact = cloneValidArtifact();
    const cid =
      'ipfs:bafybeigdyrzt2w7m3u5kwf5m6u4w7j2g3ctj7hwv7xwm3pt6z4f6xv2f3e';
    const app = makeApp({ fixtures: [{ cid, artifact: validArtifact }] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-station-mismatch',
      stationId: 'station-x',
      calibrationAttestationCid: cid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.SUBJECT_STATION_MISMATCH,
    );
  });

  test('rejects inverted time window with CAL_ATTESTATION_TIME_WINDOW_INVALID', async () => {
    const artifact = cloneValidArtifact();
    artifact.attestation.issuedAt = '2026-12-31T00:00:00.000Z';
    artifact.attestation.expiresAt = '2026-01-01T00:00:00.000Z';
    const cid = 'arweave:fffffffffffffffffffffffffffffffffffffffffff';
    const app = makeApp({ fixtures: [{ cid, artifact }] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-inverted-window',
      stationId: 'station-a',
      calibrationAttestationCid: cid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.ATTESTATION_TIME_WINDOW_INVALID,
    );
  });

  test('rejects future-dated attestation with CAL_ATTESTATION_NOT_YET_VALID', async () => {
    const artifact = cloneValidArtifact();
    artifact.attestation.issuedAt = '2030-01-01T00:00:00.000Z';
    artifact.attestation.expiresAt = '2031-01-01T00:00:00.000Z';
    const cid = 'arweave:ggggggggggggggggggggggggggggggggggggggggggg';
    const app = makeApp({ fixtures: [{ cid, artifact }] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-future-dated',
      stationId: 'station-a',
      calibrationAttestationCid: cid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.ATTESTATION_NOT_YET_VALID,
    );
  });

  // --- Certificate Chain & Trust Root ---

  test('rejects empty certificate chain with CAL_CERT_CHAIN_MISSING', async () => {
    const artifact = cloneValidArtifact();
    artifact.issuer.certificateChain = [];
    const cid = 'arweave:hhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhhh';
    const app = makeApp({ fixtures: [{ cid, artifact }] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-chain-missing',
      stationId: 'station-a',
      calibrationAttestationCid: cid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.CERT_CHAIN_MISSING,
    );
  });

  test('rejects broken certificate chain with CAL_CERT_CHAIN_BROKEN', async () => {
    const artifact = cloneValidArtifact();
    artifact.issuer.certificateChain[0].subject = 'Wrong Subject';
    const cid = 'arweave:iiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiiii';
    const app = makeApp({ fixtures: [{ cid, artifact }] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-chain-broken',
      stationId: 'station-a',
      calibrationAttestationCid: cid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.CERT_CHAIN_BROKEN,
    );
  });

  test('rejects future-dated certificate with CAL_CERT_NOT_YET_VALID', async () => {
    const artifact = cloneValidArtifact();
    artifact.issuer.certificateChain[0].notBefore = '2030-01-01T00:00:00.000Z';
    artifact.issuer.certificateChain[0].notAfter = '2035-01-01T00:00:00.000Z';
    const cid = 'arweave:jjjjjjjjjjjjjjjjjjjjjjjjjjjjjjjjjjjjjjjjjjj';
    const app = makeApp({ fixtures: [{ cid, artifact }] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-cert-future',
      stationId: 'station-a',
      calibrationAttestationCid: cid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.CERT_NOT_YET_VALID,
    );
  });

  test('rejects expired certificate with CAL_CERT_EXPIRED', async () => {
    const artifact = cloneValidArtifact();
    artifact.issuer.certificateChain[0].notBefore = '2020-01-01T00:00:00.000Z';
    artifact.issuer.certificateChain[0].notAfter = '2024-01-01T00:00:00.000Z';
    const cid = 'arweave:kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk';
    const app = makeApp({ fixtures: [{ cid, artifact }] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-cert-expired',
      stationId: 'station-a',
      calibrationAttestationCid: cid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.CERT_EXPIRED,
    );
  });

  test('rejects when no trust roots configured with CAL_TRUST_ROOT_UNCONFIGURED', async () => {
    const artifact = cloneValidArtifact();
    const cid =
      'ipfs:bafybeigdyrzt2w7m3u5kwf5m6u4w7j2g3ctj7hwv7xwm3pt6z4f6xv2f3e';
    const app = makeApp({ fixtures: [{ cid, artifact }], trustRoots: [] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-no-trust-roots',
      stationId: 'station-a',
      calibrationAttestationCid: cid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.TRUST_ROOT_UNCONFIGURED,
    );
  });

  test('rejects unknown root fingerprint with CAL_ISSUER_UNTRUSTED_ROOT', async () => {
    const artifact = cloneValidArtifact();
    artifact.issuer.certificateChain[2].fingerprintSha256 =
      'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';
    const cid = 'arweave:lllllllllllllllllllllllllllllllllllllllllll';
    const app = makeApp({ fixtures: [{ cid, artifact }] });

    const res = await app.verifyCalibrationAttestation({
      commitId: 'commit-untrusted-root',
      stationId: 'station-a',
      calibrationAttestationCid: cid,
    });

    expect(res.status).toBe('rejected');
    expect(res.reasonCodes).toContain(
      CalibrationVerificationReasonCodes.ISSUER_UNTRUSTED_ROOT,
    );
  });

  // --- Summary lookups ---

  test('looks up a summary by verification id, null when unknown', async () => {
    const cid =
      'ipfs:bafybeigdyrzt2w7m3u5kwf5m6u4w7j2g3ctj7hwv7xwm3pt6z4f6xv2f3e';
    const artifact = cloneValidArtifact();
    const app = makeApp({ fixtures: [{ cid, artifact }] });

    const postRes = await app.verifyCalibrationAttestation({
      commitId: 'commit-get-by-id',
      stationId: 'station-a',
      calibrationAttestationCid: cid,
    });

    expect(postRes.status).toBe('rejected');
    const verificationId = postRes.verificationId;
    expect(typeof verificationId).toBe('string');

    expect(app.getSummaryByVerificationId(verificationId)).toMatchObject({
      verificationId,
      commitId: 'commit-get-by-id',
      status: 'rejected',
    });
    expect(app.getSummaryByVerificationId('0'.repeat(64))).toBeNull();
  });

  test('looks up a summary by commit id, null when unknown', async () => {
    const cid =
      'ipfs:bafybeigdyrzt2w7m3u5kwf5m6u4w7j2g3ctj7hwv7xwm3pt6z4f6xv2f3e';
    const artifact = cloneValidArtifact();
    const app = makeApp({ fixtures: [{ cid, artifact }] });

    const postRes = await app.verifyCalibrationAttestation({
      commitId: 'commit-get-by-commit',
      stationId: 'station-a',
      calibrationAttestationCid: cid,
    });

    expect(postRes.status).toBe('rejected');

    expect(app.getSummaryByCommitId('commit-get-by-commit')).toMatchObject({
      commitId: 'commit-get-by-commit',
      status: 'rejected',
    });
    expect(app.getSummaryByCommitId('nonexistent-commit')).toBeNull();
  });
});
