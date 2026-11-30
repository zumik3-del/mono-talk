import { useCallback, useId, useRef, useState, type RefObject } from "react";
import type { MeResponse } from "@mono-talk/shared";
import { useI18n } from "../i18n";
import {
  MAX_MIC_SENSITIVITY,
  MIC_SENSITIVITY_OPEN_THRESHOLDS_DBFS,
  MIN_MIC_SENSITIVITY,
  readJoinMuted,
  readMicSensitivity,
  writeJoinMuted,
  writeMicSensitivity,
} from "../settings/deviceSettings";
import { Avatar } from "./ui/Avatar";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { Dialog } from "./ui/Dialog";
import { LocaleSwitch } from "./LocaleSwitch";

/**
 * Signed-in identity control: a trigger showing the rider's avatar and name,
 * and the profile dialog it opens (role, language, device settings, admin
 * entry, logout). Used by every signed-in surface, including the compact
 * in-call header.
 */

export interface ProfileButtonProps {
  readonly me: MeResponse;
  readonly onLogout: () => void;
  readonly onNavigate: (path: string) => void;
}

export function ProfileButton({
  me,
  onLogout,
  onNavigate,
}: ProfileButtonProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const close = useCallback((): void => {
    setOpen(false);
  }, []);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="profile-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setOpen(true);
        }}
        className="flex max-w-[12rem] items-center gap-2 rounded-full border border-line bg-surface-panel py-1 pr-3 pl-1 text-left transition-colors hover:border-line-strong"
      >
        <Avatar name={me.user.name} pictureUrl={me.user.pictureUrl} />
        <span className="min-w-0 truncate text-xs font-semibold text-primary">
          {me.user.name}
        </span>
      </button>
      {open ? (
        <ProfileDialog
          me={me}
          onClose={close}
          onLogout={onLogout}
          onNavigate={onNavigate}
          returnFocusRef={triggerRef}
        />
      ) : null}
    </>
  );
}

export interface ProfileDialogProps {
  readonly me: MeResponse;
  readonly onClose: () => void;
  readonly onLogout: () => void;
  readonly onNavigate: (path: string) => void;
  /** Trigger that receives focus again once the dialog closes. */
  readonly returnFocusRef?: RefObject<HTMLElement | null>;
}

export function ProfileDialog({
  me,
  onClose,
  onLogout,
  onNavigate,
  returnFocusRef,
}: ProfileDialogProps) {
  const { t } = useI18n();
  const sensitivityId = useId();
  const [joinMuted, setJoinMuted] = useState(readJoinMuted);
  const [sensitivity, setSensitivity] = useState(readMicSensitivity);
  const sensitivityLabel = t("profileMicSensitivityLevel", {
    level: sensitivity + 1,
    total: MIC_SENSITIVITY_OPEN_THRESHOLDS_DBFS.length,
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={t("profileTitle")}
      closeLabel={t("profileClose")}
      closeTestId="profile-close"
      returnFocusRef={returnFocusRef}
      testId="profile-dialog"
    >
      <div className="flex items-center gap-3">
        <Avatar
          name={me.user.name}
          pictureUrl={me.user.pictureUrl}
          size="lg"
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-primary">
            {me.user.name}
          </p>
          <p className="truncate text-xs text-muted">{me.user.email}</p>
        </div>
        <Badge tone="neutral" className="ml-auto">
          {me.user.isAdmin ? t("profileRoleAdmin") : t("profileRoleRider")}
        </Badge>
      </div>

      <div className="mt-4 flex items-center justify-between gap-3">
        <span className="text-xs text-faint">{t("languageLabel")}</span>
        <LocaleSwitch />
      </div>

      <label className="mt-4 flex items-center justify-between gap-3">
        <span className="text-xs text-faint">{t("profileJoinMuted")}</span>
        <input
          type="checkbox"
          role="switch"
          data-testid="profile-join-muted"
          checked={joinMuted}
          onChange={(event) => {
            const next = event.target.checked;
            setJoinMuted(next);
            writeJoinMuted(next);
          }}
          className="h-5 w-5 shrink-0 accent-accent"
        />
      </label>

      <div className="mt-4 flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3">
          <label htmlFor={sensitivityId} className="text-xs text-faint">
            {t("profileMicSensitivity")}
          </label>
          <span className="text-xs text-muted">{sensitivityLabel}</span>
        </div>
        <input
          id={sensitivityId}
          data-testid="profile-mic-sensitivity"
          type="range"
          min={MIN_MIC_SENSITIVITY}
          max={MAX_MIC_SENSITIVITY}
          step={1}
          value={sensitivity}
          aria-valuetext={sensitivityLabel}
          onChange={(event) => {
            const next = Number(event.target.value);
            setSensitivity(next);
            writeMicSensitivity(next);
          }}
          className="w-full accent-accent"
        />
      </div>

      {me.user.isAdmin ? (
        <Button
          variant="secondary"
          className="mt-4 w-full"
          onClick={() => {
            onClose();
            onNavigate("/admin");
          }}
        >
          {t("navAdmin")}
        </Button>
      ) : null}

      <Button
        variant="danger-quiet"
        className="mt-2 w-full"
        onClick={() => {
          onClose();
          onLogout();
        }}
      >
        {t("logout")}
      </Button>
    </Dialog>
  );
}
