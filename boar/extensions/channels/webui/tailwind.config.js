// Tailwind build config for the BoarAi WebUI.
//
// The UI ships a PRECOMPILED stylesheet (static/css/tailwind.css) instead of
// the Play CDN's browser-side JIT. The repo stays zero-build: this config is
// the SOURCE of the committed artifact, kept next to it so the palette stays
// under version control (guarded by tests/test_webui_brand_theme.py) and the
// CSS can always be reproduced.
//
// Rebuild (any machine with Node; run from THIS directory):
//   npx tailwindcss@3.4.17 -c tailwind.config.js -i tailwind.input.css \
//     -o static/css/tailwind.css --minify
//
// 3.4.17 matches the version the Play CDN used to ship, so the generated
// utilities are the same ones the UI was styled against.
// After changing ANY class name in templates/JS or any token below, rebuild
// and commit static/css/tailwind.css — a static build only emits the classes
// it finds in `content`.
module.exports = {
  darkMode: 'class',
  content: [
    './static/index.html',
    './static/js/**/*.js',
  ],
  theme: {
    extend: {
      colors: {
        // Brand actions resolve through variables.css; accents stay semantic.
        primary: {
          DEFAULT: 'rgb(var(--primary-rgb) / <alpha-value>)',
          light: 'rgb(var(--primary-400) / <alpha-value>)',
          dark: 'rgb(var(--primary-700) / <alpha-value>)',
          50: 'rgb(var(--primary-50) / <alpha-value>)',
          100: 'rgb(var(--primary-100) / <alpha-value>)',
          200: 'rgb(var(--primary-200) / <alpha-value>)',
          300: 'rgb(var(--primary-300) / <alpha-value>)',
          400: 'rgb(var(--primary-400) / <alpha-value>)',
          500: 'rgb(var(--primary-500) / <alpha-value>)',
          600: 'rgb(var(--primary-600) / <alpha-value>)',
          700: 'rgb(var(--primary-700) / <alpha-value>)',
          800: 'rgb(var(--primary-800) / <alpha-value>)',
          900: 'rgb(var(--primary-900) / <alpha-value>)',
          950: 'rgb(var(--primary-950) / <alpha-value>)',
        },
        // Cool slate ramp. `150`/`750` are project-specific steps a few
        // panels already use; they must stay declared or those utilities
        // stop being emitted.
        gray: {
          50: 'rgb(var(--gray-50) / <alpha-value>)',
          100: 'rgb(var(--gray-100) / <alpha-value>)',
          150: 'rgb(var(--gray-150) / <alpha-value>)',
          200: 'rgb(var(--gray-200) / <alpha-value>)',
          300: 'rgb(var(--gray-300) / <alpha-value>)',
          400: 'rgb(var(--gray-400) / <alpha-value>)',
          500: 'rgb(var(--gray-500) / <alpha-value>)',
          600: 'rgb(var(--gray-600) / <alpha-value>)',
          700: 'rgb(var(--gray-700) / <alpha-value>)',
          750: 'rgb(var(--gray-750) / <alpha-value>)',
          800: 'rgb(var(--gray-800) / <alpha-value>)',
          900: 'rgb(var(--gray-900) / <alpha-value>)',
          950: 'rgb(var(--gray-950) / <alpha-value>)',
        },
        mint: {
          DEFAULT: 'rgb(var(--mint-500) / <alpha-value>)',
          soft: 'rgb(var(--mint-50) / <alpha-value>)',
          dark: 'rgb(var(--mint-700) / <alpha-value>)',
          50: 'rgb(var(--mint-50) / <alpha-value>)',
          100: 'rgb(var(--mint-100) / <alpha-value>)',
          200: 'rgb(var(--mint-200) / <alpha-value>)',
          300: 'rgb(var(--mint-300) / <alpha-value>)',
          400: 'rgb(var(--mint-400) / <alpha-value>)',
          500: 'rgb(var(--mint-500) / <alpha-value>)',
          600: 'rgb(var(--mint-600) / <alpha-value>)',
          700: 'rgb(var(--mint-700) / <alpha-value>)',
          800: 'rgb(var(--mint-800) / <alpha-value>)',
          900: 'rgb(var(--mint-900) / <alpha-value>)',
          950: 'rgb(var(--mint-950) / <alpha-value>)',
        },
        sun: {
          DEFAULT: 'rgb(var(--sun-500) / <alpha-value>)',
          soft: 'rgb(var(--sun-50) / <alpha-value>)',
          dark: 'rgb(var(--sun-700) / <alpha-value>)',
          50: 'rgb(var(--sun-50) / <alpha-value>)',
          100: 'rgb(var(--sun-100) / <alpha-value>)',
          200: 'rgb(var(--sun-200) / <alpha-value>)',
          300: 'rgb(var(--sun-300) / <alpha-value>)',
          400: 'rgb(var(--sun-400) / <alpha-value>)',
          500: 'rgb(var(--sun-500) / <alpha-value>)',
          600: 'rgb(var(--sun-600) / <alpha-value>)',
          700: 'rgb(var(--sun-700) / <alpha-value>)',
          800: 'rgb(var(--sun-800) / <alpha-value>)',
          900: 'rgb(var(--sun-900) / <alpha-value>)',
          950: 'rgb(var(--sun-950) / <alpha-value>)',
        },
        error: {
          DEFAULT: 'rgb(var(--error-600) / <alpha-value>)',
          light: 'rgb(var(--error-400) / <alpha-value>)',
          dark: 'rgb(var(--error-700) / <alpha-value>)',
        },
        // `white` deliberately stays Tailwind's literal #fff: templates use
        // bg-white only as the light half of a `bg-white dark:bg-gray-XXX`
        // pair, plus a few translucent overlays (bg-white/10) that must stay
        // white on top of a coloured surface. Card surfaces that need to
        // follow the theme use .glass-card / .surface-content instead.
      },
      fontFamily: {
        sans: ['Inter', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', 'Oxygen', 'Ubuntu', 'sans-serif'],
        mono: ['JetBrains Mono', 'Fira Code', 'Consolas', 'monospace'],
      },
      // `navbar` also drives h-navbar / pt-navbar. Keep it equal to
      // --navbar-height in variables.css: the CSS var wins for hand-written
      // rules, this one for utilities, and a mismatch offsets every page.
      spacing: {
        navbar: '52px',
        statusbar: '40px',
      },
      // Semantic radii. These must be declared here or the `rounded-card` /
      // `rounded-control` / `rounded-pill` utilities silently never emit —
      // the class survives in the template but renders square corners.
      borderRadius: {
        card: 'var(--radius-card)',
        control: 'var(--radius-control)',
        pill: 'var(--radius-pill)',
      },
      backdropBlur: {
        xs: '2px',
        glass: '14px',
      },
      animation: {
        'pulse-slow': 'pulse 3s cubic-bezier(0.4, 0, 0.6, 1) infinite',
        'bounce-slow': 'bounce 2s infinite',
        'fade-in': 'fadeIn 0.3s ease-in-out',
        'slide-up': 'slideUp 0.3s ease-out',
        'slide-down': 'slideDown 0.3s ease-out',
        glow: 'glow 2s ease-in-out infinite alternate',
      },
      keyframes: {
        fadeIn: {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        slideUp: {
          '0%': { opacity: '0', transform: 'translateY(10px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        slideDown: {
          '0%': { opacity: '0', transform: 'translateY(-10px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        glow: {
          '0%': { boxShadow: '0 0 5px rgba(242, 121, 166, 0.5)' },
          '100%': { boxShadow: '0 0 20px rgba(242, 121, 166, 0.8)' },
        },
      },
    },
  },
  plugins: [],
};
