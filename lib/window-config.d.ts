export interface PublicClientConfig {
  publicMode: boolean;
  deliveryMode: "local" | "r2";
  turnstileSiteKey?: string;
  providers: {
    github: boolean;
    google: boolean;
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
