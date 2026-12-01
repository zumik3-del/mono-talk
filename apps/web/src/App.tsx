import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import type { MeResponse } from "@mono-talk/shared";
import { fetchMe, logout } from "./api/auth";
import { ApiRequestError } from "./api/client";
import { AuthShell } from "./components/AuthShell";
import { Button } from "./components/ui/Button";
import { Callout } from "./components/ui/Callout";
import { SECTION_TITLE } from "./components/ui/heading";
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
        <p className="text-sm text-muted">{t("loadingSession")}</p>
      </AuthShell>
    );
  }

  if (auth.kind === "error") {
    return (
      <AuthShell>
        <Callout
          tone="danger"
          action={
            <Button
              onClick={() => {
                setAttempt((current) => current + 1);
              }}
            >
              {t("retry")}
            </Button>
          }
        >
          {t("sessionError")}
        </Callout>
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
        <AuthShell>
          <h2 className={SECTION_TITLE}>{t("forbiddenTitle")}</h2>
          <p className="mt-2 text-sm text-secondary">{t("forbiddenBody")}</p>
          <div className="mt-6 flex flex-wrap gap-2">
            <Button
              variant="secondary"
              onClick={() => {
                navigate("/rooms");
              }}
            >
              {t("backHome")}
            </Button>
            <Button variant="secondary" onClick={requestLogout}>
              {t("logout")}
            </Button>
          </div>
        </AuthShell>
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
            <p className="text-sm text-muted">{t("healthLoading")}</p>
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
