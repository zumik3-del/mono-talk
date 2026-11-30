import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import type { MeResponse } from "@mono-talk/shared";
import { fetchMe, logout } from "./api/auth";
import { ApiRequestError } from "./api/client";
import { AuthShell } from "./components/AuthShell";
import { useI18n } from "./i18n";
import { AdminScreen } from "./screens/AdminScreen";
import { LoginScreen } from "./screens/LoginScreen";
import { NoAccessScreen } from "./screens/NoAccessScreen";
import { RoomsScreen } from "./screens/RoomsScreen";

/**
 * LiveKit and the media pipeline are only needed inside a call, so the room
 * screen is split out of the initial bundle (the login/admin shell stays
 * small). Vite emits a separate chunk on first navigation to `/rooms/:id`.
 */
const RoomScreen = lazy(() =>
  import("./screens/RoomScreen").then((module) => ({
    default: module.RoomScreen,
  })),
);

type AuthState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "unauthenticated"; readonly expired: boolean }
  | { readonly kind: "denied" }
  | { readonly kind: "authenticated"; readonly me: MeResponse };

/** Minimal history-based pathname hook; the app has no router dependency. */
function usePathname(): [string, (next: string) => void] {
  const [pathname, setPathname] = useState<string>(
    () => globalThis.location.pathname,
  );

  useEffect(() => {
    const onPopState = (): void => {
      setPathname(globalThis.location.pathname);
    };
    globalThis.addEventListener("popstate", onPopState);
    return () => {
      globalThis.removeEventListener("popstate", onPopState);
    };
  }, []);

  const navigate = useCallback((next: string): void => {
    if (globalThis.location.pathname !== next) {
      globalThis.history.pushState({}, "", next);
    }
    setPathname(next);
  }, []);

  return [pathname, navigate];
}

/** Extracts the room id from `/rooms/:roomId`. */
function matchRoomId(pathname: string): string | null {
  const match = /^\/rooms\/([^/]+)\/?$/.exec(pathname);
  if (match === null) {
    return null;
  }
  try {
    return decodeURIComponent(match[1] ?? "");
  } catch {
    return null;
  }
}

function ForbiddenScreen({
  onBack,
  onLogout,
}: {
  readonly onBack: () => void;
  readonly onLogout: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 px-5 py-8">
        <h1 className="text-2xl font-semibold">{t("forbiddenTitle")}</h1>
        <p className="text-sm text-slate-400">{t("forbiddenBody")}</p>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onBack}
            className="rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-200"
          >
            {t("backHome")}
          </button>
          <button
            type="button"
            onClick={onLogout}
            className="rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-200"
          >
            {t("logout")}
          </button>
        </div>
      </main>
    </div>
  );
}

/**
 * Session-aware routing (design §8.2).
 *
 * The first `/api/me` decides between the login screen, the no-access screen
 * and the signed-in shell; the admin screen is additionally gated on
 * `isAdmin` (the API enforces the same rule independently).
 */
export function App() {
  const { t } = useI18n();
  const [auth, setAuth] = useState<AuthState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [pathname, navigate] = usePathname();

  useEffect(() => {
    let cancelled = false;
    setAuth({ kind: "loading" });
    fetchMe()
      .then((me) => {
        if (!cancelled) {
          setAuth({ kind: "authenticated", me });
        }
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        if (error instanceof ApiRequestError) {
          if (error.code === "UNAUTHENTICATED") {
            setAuth({ kind: "unauthenticated", expired: false });
            return;
          }
          if (error.code === "NOT_ALLOWED") {
            setAuth({ kind: "denied" });
            return;
          }
        }
        console.error("session request failed", error);
        setAuth({ kind: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  useEffect(() => {
    if (auth.kind === "unauthenticated" && pathname !== "/login") {
      navigate("/login");
    } else if (auth.kind === "denied" && pathname !== "/no-access") {
      navigate("/no-access");
    } else if (
      auth.kind === "authenticated" &&
      (pathname === "/login" || pathname === "/no-access")
    ) {
      navigate("/rooms");
    } else if (auth.kind === "authenticated" && pathname === "/") {
      navigate("/rooms");
    }
  }, [auth.kind, pathname, navigate]);

  const handleLogout = useCallback(async (): Promise<void> => {
    try {
      await logout();
    } catch {
      // The cookie may already be gone; fall through to the local reset.
    }
    setAuth({ kind: "unauthenticated", expired: false });
    navigate("/login");
  }, [navigate]);

  const requestLogout = useCallback((): void => {
    void handleLogout();
  }, [handleLogout]);

  if (auth.kind === "loading") {
    return (
      <AuthShell>
        <p className="text-sm text-slate-400">{t("loadingSession")}</p>
      </AuthShell>
    );
  }

  if (auth.kind === "error") {
    return (
      <AuthShell>
        <p className="text-sm text-rose-400">{t("sessionError")}</p>
        <button
          type="button"
          onClick={() => {
            setAttempt((current) => current + 1);
          }}
          className="mt-4 rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-200"
        >
          {t("retry")}
        </button>
      </AuthShell>
    );
  }

  if (auth.kind === "unauthenticated") {
    return <LoginScreen expired={auth.expired} />;
  }

  if (auth.kind === "denied") {
    return <NoAccessScreen />;
  }

  if (pathname.startsWith("/admin")) {
    if (!auth.me.user.isAdmin) {
      return (
        <ForbiddenScreen
          onBack={() => {
            navigate("/rooms");
          }}
          onLogout={requestLogout}
        />
      );
    }
    return (
      <AdminScreen
        me={auth.me}
        onLogout={requestLogout}
        onNavigate={navigate}
      />
    );
  }

  const roomId = matchRoomId(pathname);
  if (roomId !== null) {
    return (
      <Suspense
        fallback={
          <AuthShell>
            <p className="text-sm text-slate-400">{t("healthLoading")}</p>
          </AuthShell>
        }
      >
        <RoomScreen
          roomId={roomId}
          me={auth.me}
          onLogout={requestLogout}
          onNavigate={navigate}
        />
      </Suspense>
    );
  }

  return (
    <RoomsScreen
      me={auth.me}
      onLogout={requestLogout}
      onNavigate={navigate}
    />
  );
}
