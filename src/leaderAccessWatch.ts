type AccessProbe<T> = {
  data: T | null;
  error: unknown;
  status: number;
};

export function watchLeaderAccess<T extends {status:string}>(
  read: () => PromiseLike<AccessProbe<T>>,
  onLost: (request: T | null) => void,
) {
  let active = true;
  let running = false;
  return {
    async check() {
      if (!active || running) return;
      running = true;
      try {
        const result = await read();
        if (!active) return;
        if (result.status === 401 || result.status === 403) {
          onLost(null);
        } else if (!result.error && result.data?.status !== 'approved') {
          onLost(result.data);
        }
      } catch {
        // A transient failure does not give or revoke grants. Supabase still checks RLS on data access.
      } finally {
        running = false;
      }
    },
    stop() { active = false; },
  };
}
