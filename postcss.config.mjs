const config = {
  plugins: {
    // Look for class candidates under `src` only. Tailwind's default base is the whole repository, where the
    // vendored OpenCode tree (resource/opencode/upstream) contributes classes of its own: about 74 KB more CSS
    // and twice the compile time. Nothing outside `src` uses the CSS this build generates.
    "@tailwindcss/postcss": { base: "./src" },
  },
};

export default config;
