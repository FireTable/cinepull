export interface PublicClientConfig {
  publicMode: boolean;
  deliveryMode: "local" | "r2";
  turnstileSiteKey?: string;
  providers: {
    github: boolean;
    google: boolean;
    /** Present (true) only when Logto / FireTable ID sign-in is configured */
    logto?: boolean;
  };
  githubStarRepo: string;
  xHandle: string;
}

declare global {
  interface Window {
    __CONFIG__?: PublicClientConfig;
  }
}

export {};
