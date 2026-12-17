import type { Config } from "tailwindcss";
import animate from "tailwindcss-animate";

/**
 * "Canadian paper" design tokens. See docs/design/visual-language.md for
 * what each token is for; the names below are a contract other surfaces
 * (notebook, charts) style against, so rename nothing; change values only.
 */
const config: Config = {
  darkMode: "class",
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    "./lib/**/*.{ts,tsx}",
  ],
  theme: {
    // Paper has square corners. The whole radius scale is pulled in so
    // every existing `rounded-*` class reads as cut stock, not a bubble.
    // `rounded-full` stays round for dots and avatars.
    borderRadius: {
      none: "0",
      sm: "1px",
      DEFAULT: "2px",
      md: "2px",
      lg: "3px",
      xl: "3px",
      "2xl": "4px",
      "3xl": "6px",
      full: "9999px",
    },
    // Shadows read as a sheet lifted off the desk: a hairline underneath
    // and a soft, warm, offset fall-off. No glow.
    boxShadow: {
      none: "none",
      sm: "0 1px 0 rgba(27, 26, 23, 0.05)",
      DEFAULT: "0 1px 0 rgba(27, 26, 23, 0.06), 0 2px 6px -3px rgba(70, 52, 24, 0.12)",
      md: "0 1px 0 rgba(27, 26, 23, 0.06), 0 8px 18px -10px rgba(70, 52, 24, 0.22)",
      lg: "0 1px 0 rgba(27, 26, 23, 0.06), 0 16px 32px -16px rgba(70, 52, 24, 0.28)",
      xl: "0 1px 0 rgba(27, 26, 23, 0.06), 0 24px 48px -22px rgba(70, 52, 24, 0.32)",
      "2xl": "0 1px 0 rgba(27, 26, 23, 0.06), 0 32px 64px -28px rgba(70, 52, 24, 0.36)",
      inner: "inset 0 1px 2px rgba(70, 52, 24, 0.08)",
    },
    extend: {
      colors: {
        // ---- Contract names (values re-themed) -------------------------
        canvas: "#F6F1E6", // the paper stock every page sits on
        "surface-soft": "#EDE5D4", // a deeper stock: wells, chips, table heads
        "surface-card": "#E3D9C4", // deepest stock: pressed / selected fills
        ink: "#1B1A17", // headings, figures, primary text
        body: "#34302A", // running text
        muted: "#675F53", // captions, labels (5.6:1 on canvas)
        hairline: "#DCD3C1", // 1px rules between things
        coral: "#C1271B", // Canadian red: primary action + accent. Text on it: paper/white
        "coral-active": "#A21F15", // pressed / hover red
        navy: "#1F4470", // ink-blue: links, focus rings, data emphasis
        polar: "#D8CFBC", // neutral fill for inactive marks
        teal: "#2C6A66", // spruce: secondary data accent
        amber: "#B7791F", // prairie gold: warnings, highlights (fills; text use #8F5D12)
        success: "#2E6B47",
        error: "#B42318",
        // Card stock. `bg-white` is used for every raised surface, so white
        // is re-pointed at a warm sheet rather than screen white.
        white: "#FFFCF5",

        // ---- New tokens -------------------------------------------------
        paper: {
          DEFAULT: "#F6F1E6",
          deep: "#EDE5D4",
          card: "#FFFCF5",
          edge: "#E6DCC8",
        },
        rule: {
          DEFAULT: "#C9BEA8", // a stronger rule: section breaks, table heads
          strong: "#1B1A17", // ink rule (Gauge-style framed boxes)
        },
        red: {
          DEFAULT: "#C1271B",
          flag: "#D52B1E", // the flag red; large marks only (4.9:1 with white)
          deep: "#A21F15",
          tint: "#F6E2DC",
        },
        gold: { DEFAULT: "#B7791F", text: "#8F5D12" },
        // Categorical chart palette. Order matters: the first six are the
        // colour-blind-checked core. See visual-language.md.
        chart: {
          1: "#1F5F99", // St. Lawrence blue
          2: "#C1271B", // maple red
          3: "#B7791F", // prairie gold
          4: "#2A8C9E", // glacier teal
          5: "#B0558A", // fireweed
          6: "#2F7D5B", // boreal green
          7: "#8A5A3B", // birch bark
          8: "#5E6670", // shield granite
        },
      },
      fontFamily: {
        // Two families. sans (Plex Sans): headlines, body, answers,
        // tables, figures. serif/display: kept names, now Plex Sans too.
        // mono (Plex Mono): buttons and small uppercase UI labels only.
        sans: ["var(--font-sans)", "system-ui", "sans-serif"],
        serif: ["var(--font-sans)", "system-ui", "sans-serif"],
        display: ["var(--font-sans)", "system-ui", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "monospace"],
      },
      letterSpacing: {
        label: "0.12em",
      },
      keyframes: {
        rise: {
          from: { opacity: "0", transform: "translateY(6px)" },
          to: { opacity: "1", transform: "none" },
        },
        shimmer: {
          "0%": { backgroundPosition: "200% 0" },
          "100%": { backgroundPosition: "-200% 0" },
        },
        "dot-blink": {
          "0%, 60%, 100%": { opacity: "0.25" },
          "30%": { opacity: "1" },
        },
        "leaf-pulse": {
          "0%, 100%": { transform: "scale(0.82)", opacity: "0.7" },
          "50%": { transform: "scale(1.04)", opacity: "1" },
        },
      },
      animation: {
        rise: "rise 0.3s ease both",
        shimmer: "shimmer 1.4s infinite",
        "dot-blink": "dot-blink 1.2s infinite",
        "leaf-pulse": "leaf-pulse 1.4s ease-in-out infinite",
      },
    },
  },
  plugins: [animate],
};

export default config;
