import { computed } from 'vue';
import { state } from '../state.js';

/**
 * Session lookup by id, for rows and headers that need "the full session
 * behind this id". One shared map, rebuilt when `state.sessions` changes,
 * instead of a `find` per use, which made a list of N rows O(N²).
 */
const sessionsById = computed(() => new Map(state.sessions.map(session => [session.id, session])));

export function useSessionsById() {
  return sessionsById;
}
