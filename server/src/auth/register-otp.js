'use strict';
const { randomInt, createHash, randomBytes } = require('node:crypto');
const { HTTP_STATUS } = require('../http/status');
const { hashPassword } = require('./passwords');
const { accountFailure, databaseNow, createSessionTools } = require('./session-core');
const { allocateDisplayName } = require('../profile/names');

const OTP_DIGITS = 6;
const OTP_LIFETIME_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const USERNAME_RANDOM_BYTES = 14;
const AUTH_TX_TIMEOUT_MS = 10000;

function hashOtp(otp) {
  return createHash('sha256').update(`reg-otp:${otp}`).digest('hex');
}

function otpMessage(otp, email) {
  const text = `Your Territory Run verification code\n\n${otp}\n\nEnter this in the app to finish creating your account. It expires in 10 minutes.\n\nIf you did not request this, ignore this message.`;
  const html = `<main style="background:#F3EEE4;color:#1F2421;padding:24px;font-family:Arial,sans-serif"><h1>Verify your email</h1><p>Enter this code in the app to finish creating your account:</p><p style="font-size:36px;font-weight:bold;letter-spacing:10px;color:#1F5A46;margin:16px 0">${otp}</p><p>It expires in 10 minutes.</p><p>If you did not request this, ignore this message.</p></main>`;
  return { to: email, subject: 'Territory Run: your verification code', text, html };
}

class OtpStore {
  constructor() { this._map = new Map(); }
  set(email, record) { this._map.set(email, record); }
  get(email) {
    const r = this._map.get(email);
    if (!r) return null;
    if (r.expiresAt < Date.now()) { this._map.delete(email); return null; }
    return r;
  }
  delete(email) { this._map.delete(email); }
  prune() { const now = Date.now(); for (const [k, v] of this._map) if (v.expiresAt < now) this._map.delete(k); }
}

const _store = new OtpStore();
setInterval(() => _store.prune(), 5 * 60 * 1000).unref();

function createRegisterOtpService({ prisma, config, mailer }) {
  const { newFamily } = createSessionTools(config);

  async function requestOtp({ email }, actor) {
    const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existing) {
      return { failure: {
        status: HTTP_STATUS.CONFLICT,
        code: 'REGISTRATION_CONFLICT',
        message: 'An account with this email already exists. Try logging in instead.',
        reason: 'registration_conflict_otp_request',
      } };
    }
    const otp = String(randomInt(0, 1_000_000)).padStart(OTP_DIGITS, '0');
    _store.set(email, { otpHash: hashOtp(otp), expiresAt: Date.now() + OTP_LIFETIME_MS, attempts: 0 });
    await mailer.send(otpMessage(otp, email));
    return { message: 'A 6-digit code has been sent to your email. It expires in 10 minutes.' };
  }

  async function verifyOtp({ email, otp, password, displayName }, actor) {
    const record = _store.get(email);
    if (!record) {
      return { failure: { status: HTTP_STATUS.GONE, code: 'OTP_EXPIRED',
        message: 'The code has expired or was not requested. Please request a new one.',
        reason: 'otp_expired' } };
    }
    record.attempts += 1;
    if (record.attempts > MAX_ATTEMPTS) {
      _store.delete(email);
      return { failure: { status: HTTP_STATUS.TOO_MANY_REQUESTS, code: 'OTP_ATTEMPTS_EXCEEDED',
        message: 'Too many incorrect attempts. Please request a new code.',
        reason: 'otp_attempts_exceeded' } };
    }
    if (record.otpHash !== hashOtp(otp)) {
      return { failure: { status: HTTP_STATUS.UNAUTHORIZED, code: 'OTP_INVALID',
        message: 'The code is incorrect. Check your email and try again.',
        reason: 'otp_invalid' } };
    }
    _store.delete(email);
    const passwordHash = await hashPassword(password);
    try {
      return await prisma.$transaction(async (tx) => {
        const now = await databaseNow(tx);
        const resolvedName = await allocateDisplayName(tx, displayName);
        const user = await tx.user.create({
          data: {
            username: `u_${randomBytes(USERNAME_RANDOM_BYTES).toString('hex')}`,
            email, passwordHash, displayName: resolvedName,
            verifiedAt: now,
            authIdentities: { create: { provider: 'PASSWORD', providerSubject: email,
              emailAtSignup: email, lastUsedAt: now } },
          },
        });
        return newFamily(tx, user, actor, now);
      }, { timeout: AUTH_TX_TIMEOUT_MS });
    } catch (error) {
      if (error.code === 'P2002') {
        return { failure: { status: HTTP_STATUS.CONFLICT, code: 'REGISTRATION_CONFLICT',
          message: 'An account with this email already exists. Try logging in instead.',
          reason: 'registration_conflict_race' } };
      }
      throw error;
    }
  }

  return { requestOtp, verifyOtp };
}

module.exports = { createRegisterOtpService };
