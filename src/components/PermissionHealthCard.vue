<script setup lang="ts">
import { watch } from "vue";
import { useRouter } from "vue-router";
import {
  CircleCheck,
  CircleAlert,
  ExternalLink,
  RotateCcw,
  ShieldCheck,
} from "lucide-vue-next";
import { useI18n } from "vue-i18n";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import InlineFeedback from "@/components/InlineFeedback.vue";
import { useFeedbackMessage } from "@/composables/useFeedbackMessage";
import {
  usePermissionHealth,
  type PermissionHealthRow,
} from "@/composables/usePermissionHealth";
import { extractErrorMessage } from "@/lib/errorUtils";
import { detectPermissionPlatform } from "@/lib/microphonePermission";

const { rowList, permissionStore, isRecovering, recoveryFailed } =
  usePermissionHealth();
const feedback = useFeedbackMessage();
const { t } = useI18n();
const router = useRouter();

function statusKey(row: PermissionHealthRow): string {
  if (row.id === "monitors" && row.state === "missing") {
    return "permissionHealth.states.monitorsMissing";
  }
  return `permissionHealth.states.${row.state}`;
}

function canOpenPrivacySettings(row: PermissionHealthRow): boolean {
  return row.pane !== undefined && row.showPrivacySettings === true;
}

function hasProblem(row: PermissionHealthRow): boolean {
  return row.problem;
}

function statusClass(row: PermissionHealthRow): string {
  if (hasProblem(row)) return "text-destructive";
  if (
    row.state === "granted" ||
    row.state === "ready" ||
    row.state === "enabled"
  ) {
    return "text-primary";
  }
  return "text-muted-foreground";
}

async function openPrivacySettings(row: PermissionHealthRow) {
  if (!row.pane) return;
  try {
    await permissionStore.openPrivacySettings(row.pane);
  } catch (error) {
    feedback.show("error", extractErrorMessage(error));
  }
}

async function navigate(row: PermissionHealthRow) {
  if (!row.target) return;
  await router.push(row.target);
}

async function retryRecovery() {
  const ready = await permissionStore.ensure(true);
  if (ready) {
    feedback.show("success", t("permissionHealth.recoverySuccess"));
    return;
  }
  feedback.show(
    "error",
    detectPermissionPlatform() === "macos"
      ? t("permissionHealth.recoveryFailedMac")
      : t("permissionHealth.recoveryFailed"),
    { persistent: true },
  );
}

watch(
  [recoveryFailed, () => permissionStore.status?.monitorsReady === true],
  ([failed, monitorsReady]) => {
    if (failed) {
      feedback.show(
        "error",
        detectPermissionPlatform() === "macos"
          ? t("permissionHealth.recoveryFailedMac")
          : t("permissionHealth.recoveryFailed"),
        { persistent: true },
      );
      return;
    }
    if (monitorsReady) {
      feedback.hide();
    }
  },
  { immediate: true },
);
</script>

<template>
  <Card id="permission-health" data-testid="permission-health-card">
    <CardHeader class="flex-row items-center gap-3 border-b border-border">
      <ShieldCheck class="h-5 w-5 text-primary" />
      <CardTitle class="text-base">{{ $t("permissionHealth.title") }}</CardTitle>
    </CardHeader>
    <CardContent class="space-y-4 pt-5">
      <p class="text-sm text-muted-foreground">
        {{ $t("permissionHealth.description") }}
      </p>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{{ $t("permissionHealth.columns.item") }}</TableHead>
            <TableHead>{{ $t("permissionHealth.columns.status") }}</TableHead>
            <TableHead class="text-right">
              {{ $t("permissionHealth.columns.action") }}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow
            v-for="row in rowList"
            :key="row.id"
            :data-testid="`permission-health-row-${row.id}`"
          >
            <TableCell>
              <div class="font-medium">
                {{ $t(`permissionHealth.rows.${row.id}.title`) }}
              </div>
              <div class="text-xs text-muted-foreground">
                {{ $t(`permissionHealth.rows.${row.id}.description`) }}
              </div>
              <div
                v-if="row.optional"
                class="mt-1 text-xs text-muted-foreground"
              >
                {{ $t("permissionHealth.optional") }}
              </div>
            </TableCell>
            <TableCell>
              <span
                class="inline-flex items-center gap-1.5 text-sm"
                :class="statusClass(row)"
              >
                <CircleAlert
                  v-if="hasProblem(row)"
                  class="h-4 w-4"
                />
                <CircleCheck
                  v-else-if="
                    row.state === 'granted' ||
                      row.state === 'ready' ||
                      row.state === 'enabled'
                  "
                  class="h-4 w-4"
                />
                {{ $t(statusKey(row)) }}
              </span>
            </TableCell>
            <TableCell class="text-right">
              <Button
                v-if="row.action === 'retry'"
                data-testid="permission-health-retry"
                variant="outline"
                size="sm"
                :disabled="isRecovering"
                @click="retryRecovery"
              >
                <RotateCcw class="h-3.5 w-3.5" />
                {{ $t("permissionHealth.actions.retry") }}
              </Button>
              <Button
                v-else-if="canOpenPrivacySettings(row)"
                :data-testid="
                  row.id === 'accessibility'
                    ? 'permission-health-open-accessibility'
                    : undefined
                "
                variant="outline"
                size="sm"
                @click="openPrivacySettings(row)"
              >
                <ExternalLink class="h-3.5 w-3.5" />
                {{ $t("permissionHealth.actions.openSettings") }}
              </Button>
              <Button
                v-else-if="row.action === 'route'"
                variant="outline"
                size="sm"
                @click="navigate(row)"
              >
                {{ $t("permissionHealth.actions.configure") }}
              </Button>
              <span v-else class="text-xs text-muted-foreground">—</span>
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
      <InlineFeedback
        data-testid="permission-health-feedback"
        :feedback="feedback.state.value"
        class="block"
      />
    </CardContent>
  </Card>
</template>
