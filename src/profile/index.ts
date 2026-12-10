import type { ERPNextClient } from "../client/erpnext-client.js";
import { loadProfile, updateProfile } from "./store.js";
import { syncProfileFromErpnext } from "./sync.js";
import {
  EMPTY_PROFILE,
  mergeProfile,
  normalizeProfileUpdates,
  type UserProfile,
} from "./types.js";

export class UserProfileManager {
  private cached: UserProfile | null = null;

  constructor(private readonly client: ERPNextClient, private readonly sessionOnly = false) {}

  async initialize(): Promise<UserProfile> {
    this.cached = this.sessionOnly
      ? { ...EMPTY_PROFILE, _meta: { ...EMPTY_PROFILE._meta } }
      : await loadProfile();

    if (this.client.isAuthenticated()) {
      try {
        this.cached = await syncProfileFromErpnext(this.client, this.sessionOnly ? this.cached : undefined);
      } catch {
        // Profile sync is best-effort on startup.
      }
    }

    return this.cached;
  }

  async get(sync = false): Promise<UserProfile> {
    if (sync && this.client.isAuthenticated()) {
      this.cached = await syncProfileFromErpnext(this.client, this.sessionOnly ? this.cached ?? { ...EMPTY_PROFILE, _meta: { ...EMPTY_PROFILE._meta } } : undefined);
      return this.cached;
    }

    if (!this.cached) {
      this.cached = await loadProfile();
    }
    return this.cached;
  }

  async update(
    input: Record<string, unknown>
  ): Promise<{ profile: UserProfile; path: string }> {
    const updates = normalizeProfileUpdates(input);
    if (this.sessionOnly) {
      this.cached = mergeProfile(this.cached ?? EMPTY_PROFILE, updates);
      return { profile: this.cached, path: "session" };
    }
    const result = await updateProfile(updates);
    this.cached = result.profile;
    return result;
  }
}
