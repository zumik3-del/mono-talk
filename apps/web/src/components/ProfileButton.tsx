import { useCallback, useEffect, useId, useRef, useState } from "react";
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
    triggerRef.current?.focus();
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
        className="flex max-w-[12rem] items-center gap-2 rounded-full border border-slate-800 bg-slate-900 py-1 pr-3 pl-1 text-left transition-colors hover:border-slate-700"
      >
        <Avatar name={me.user.name} pictureUrl={me.user.pictureUrl} />
        <span className="min-w-0 truncate text-xs font-semibold text-slate-200">
          {me.user.name}
        </span>
      </button>
      {open ? (
        <ProfileDialog
          me={me}
          onClose={close}
          onLogout={onLogout}
          onNavigate={onNavigate}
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
}

export function ProfileDialog({
  me,
  onClose,
  onLogout,
  onNavigate,
}: ProfileDialogProps) {
  const { t } = useI18n();
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const titleId = useId();
  const sensitivityId = useId();
  const [joinMuted, setJoinMuted] = useState(readJoinMuted);
  const [sensitivity, setSensitivity] = useState(readMicSensitivity);
  const sensitivityLabel = t("profileMicSensitivityLevel", {
    level: sensitivity + 1,
    total: MIC_SENSITIVITY_OPEN_THRESHOLDS_DBFS.length,
  });

  useEffect(() => {
    // Move focus into the dialog as soon as it opens.
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-950/80 px-4 py-10"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(event) => {
          // A click inside the panel must not reach the backdrop.
          event.stopPropagation();
        }}
        className="w-full max-w-sm rounded-2xl border border-slate-800 bg-slate-900 p-5 shadow-xl"
      >
        <div className="flex items-start justify-between gap-3">
          <h2 id={titleId} className="text-lg font-semibold">
            {t("profileTitle")}
          </h2>
          <button
            ref={closeRef}
            type="button"
            data-testid="profile-close"
            onClick={onClose}
            aria-label={t("profileClose")}
            className="rounded-md border border-slate-700 px-2 py-1 text-xs text-slate-300"
          >
            ✕
          </button>
        </div>

        <div className="mt-4 flex items-center gap-3">
          <Avatar
            name={me.user.name}
            pictureUrl={me.user.pictureUrl}
            size="large"
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">{me.user.name}</p>
            <p className="truncate text-xs text-slate-400">{me.user.email}</p>
          </div>
          <span className="ml-auto shrink-0 rounded-full border border-slate-700 px-2 py-0.5 text-[10px] uppercase tracking-wide text-slate-400">
            {me.user.isAdmin ? t("profileRoleAdmin") : t("profileRoleRider")}
          </span>
        </div>

        <div className="mt-4 flex items-center justify-between gap-3">
          <span className="text-xs text-slate-500">{t("languageLabel")}</span>
          <LocaleSwitch />
        </div>

        <label className="mt-4 flex items-center justify-between gap-3">
          <span className="text-xs text-slate-500">
            {t("profileJoinMuted")}
          </span>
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
            className="h-5 w-5 shrink-0 accent-emerald-500"
          />
        </label>

        <div className="mt-4 flex flex-col gap-2">
          <div className="flex items-center justify-between gap-3">
            <label
              htmlFor={sensitivityId}
              className="text-xs text-slate-500"
            >
              {t("profileMicSensitivity")}
            </label>
            <span className="text-xs text-slate-400">{sensitivityLabel}</span>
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
            className="w-full accent-emerald-500"
          />
        </div>

        {me.user.isAdmin ? (
          <button
            type="button"
            onClick={() => {
              onClose();
              onNavigate("/admin");
            }}
            className="mt-4 w-full rounded-lg border border-emerald-700 px-3 py-2 text-sm font-semibold text-emerald-400"
          >
            {t("navAdmin")}
          </button>
        ) : null}

        <button
          type="button"
          onClick={() => {
            onClose();
            onLogout();
          }}
          className="mt-2 w-full rounded-lg border border-rose-800 px-3 py-2 text-sm text-rose-300"
        >
          {t("logout")}
        </button>
      </div>
    </div>
  );
}

function Avatar({
  name,
  pictureUrl,
  size = "small",
}: {
  readonly name: string;
  readonly pictureUrl: string | null;
  readonly size?: "small" | "large";
}) {
  const initial = name.trim().charAt(0).toUpperCase() || "?";
  const dimensions = size === "large" ? "h-12 w-12 text-base" : "h-8 w-8 text-sm";
  return (
    <span
      className={`grid ${dimensions} shrink-0 place-items-center rounded-full border border-slate-700 bg-slate-800 font-semibold text-slate-200`}
    >
      {pictureUrl !== null ? (
        <img
          src={pictureUrl}
          alt=""
          className="h-full w-full rounded-full object-cover"
          referrerPolicy="no-referrer"
        />
      ) : (
        initial
      )}
    </span>
  );
}
