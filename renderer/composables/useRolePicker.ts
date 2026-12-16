/**
 * The role picker's data (New session, and the New factory form's factory manager): the profile's roles and the enforcement table, read when the
 * picker opens, arranged by enforcement-view.ts (the Tools and Roles pages' logic). Levels are
 * derived in main; nothing is computed here.
 */
import { computed, ref, watch } from 'vue';
import { factoryClient } from '../ipc/clients.js';
import { rolePickerOptions, rolePickerWarning } from '../components/settings/tools/enforcement-view.js';
import type { RoleDefinition, RoleEnforcementTable } from '../../src/types/factory.js';

export function useRolePicker(active: () => boolean, cliType: () => string, roleId: () => string) {
  const roles = ref<RoleDefinition[]>([]);
  const table = ref<RoleEnforcementTable>({});

  watch(active, async (open) => {
    if (!open) return;
    try {
      [roles.value, table.value] = await Promise.all([factoryClient.factoryRoles(), factoryClient.factoryEnforcement()]);
    } catch {
      // No roles to offer: the picker hides its row and the spawn stays ad hoc.
      roles.value = [];
    }
  }, { immediate: true });

  const options = computed(() => roles.value.length ? rolePickerOptions(roles.value, table.value, cliType()) : undefined);
  const warning = computed(() => {
    const role = roles.value.find(r => r.id === roleId());
    return role ? rolePickerWarning(table.value, cliType(), role) : null;
  });
  return { options, warning, table };
}
