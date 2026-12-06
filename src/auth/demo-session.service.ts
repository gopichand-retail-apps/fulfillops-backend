import { createHash, randomBytes } from 'node:crypto';
import {
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import type { OrderRepository } from '../fulfillment/data/order.repository';
import { createSyntheticMemberships } from '../fulfillment/data/synthetic-profiles';
import type {
  DemoRole,
  WarehouseMembershipProfile,
} from '../fulfillment/domain/order';
import { ORDER_REPOSITORY } from '../fulfillment/fulfillment.tokens';

export const DEMO_SESSION_COOKIE = 'fulfillops_session';
export const DEMO_SESSION_TTL_SECONDS = 8 * 60 * 60;
export const MAX_DEMO_SESSIONS = 1_000;

export type DemoProfile = {
  id: string;
  role: DemoRole;
  warehouseId: string;
  warehouseName: string;
  timeZone: string;
};

export type SessionActor = {
  memberId: string;
  warehouseId: string;
  role: DemoRole;
};

type DemoSession = SessionActor & {
  expiresAt: number;
};

const tokenPattern = /^[a-f0-9]{64}$/;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function readCookie(cookieHeader: string | undefined): string | undefined {
  const cookie = cookieHeader
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${DEMO_SESSION_COOKIE}=`))
    ?.slice(DEMO_SESSION_COOKIE.length + 1);

  return cookie && tokenPattern.test(cookie) ? cookie : undefined;
}

function toDemoProfile(profile: WarehouseMembershipProfile): DemoProfile {
  return {
    id: profile.id,
    role: profile.role,
    warehouseId: profile.warehouseId,
    warehouseName: profile.warehouseName,
    timeZone: profile.timeZone,
  };
}

@Injectable()
export class DemoSessionService {
  private readonly sessions = new Map<string, DemoSession>();
  private readonly fallbackProfiles = createSyntheticMemberships();

  constructor(
    @Optional()
    @Inject(ORDER_REPOSITORY)
    private readonly orders?: OrderRepository,
  ) {}

  listProfiles(): DemoProfile[] {
    this.requireLocalEnvironment();
    const active = this.orders?.listActiveProfiles
      ? this.orders.listActiveProfiles()
      : this.fallbackProfiles;
    return active.map(toDemoProfile);
  }

  createSession(
    profileId: string,
    cookieHeader?: string,
  ): { profile: DemoProfile; token: string } {
    this.requireLocalEnvironment();
    const found = this.orders?.findActiveProfile
      ? this.orders.findActiveProfile(profileId)
      : this.fallbackProfiles.find((candidate) => candidate.id === profileId);

    if (!found) {
      throw new UnauthorizedException({
        code: 'DEMO_PROFILE_INVALID',
        message: 'Select an available warehouse profile.',
      });
    }

    this.revoke(cookieHeader);
    this.removeExpiredSessions();
    if (this.sessions.size >= MAX_DEMO_SESSIONS) {
      for (const oldestKey of this.sessions.keys()) {
        this.sessions.delete(oldestKey);
        break;
      }
    }

    const token = randomBytes(32).toString('hex');
    this.sessions.set(hashToken(token), {
      memberId: found.memberId,
      warehouseId: found.warehouseId,
      role: found.role,
      expiresAt: Date.now() + DEMO_SESSION_TTL_SECONDS * 1000,
    });
    return { profile: toDemoProfile(found), token };
  }

  sessionForRequest(cookieHeader?: string): SessionActor {
    const token = readCookie(cookieHeader);
    if (!token) this.requireSession();

    const sessionKey = hashToken(token);
    const session = this.sessions.get(sessionKey);
    if (!session || session.expiresAt <= Date.now()) {
      this.sessions.delete(sessionKey);
      this.requireSession();
    }
    return {
      memberId: session.memberId,
      warehouseId: session.warehouseId,
      role: session.role,
    };
  }

  roleForSession(cookieHeader?: string): DemoRole {
    return this.sessionForRequest(cookieHeader).role;
  }

  revoke(cookieHeader?: string): void {
    const token = readCookie(cookieHeader);
    if (token) this.sessions.delete(hashToken(token));
  }

  private removeExpiredSessions(): void {
    const now = Date.now();
    for (const [key, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(key);
    }
  }

  private requireLocalEnvironment(): void {
    if (process.env.NODE_ENV === 'production') {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Route not found.',
      });
    }
  }

  private requireSession(): never {
    throw new UnauthorizedException({
      code: 'AUTH_REQUIRED',
      message: 'Choose a warehouse profile to continue.',
    });
  }
}
