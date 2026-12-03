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
        gray: {
          50: '#f7f8fa', 100: '#f0f2f5', 200: '#e4e7ec',
          300: '#d0d5dd', 400: '#98a2b3', 500: '#667085',
          600: '#475467', 700: '#344054', 750: '#1d2939',
          800: '#1d2939', 900: '#101828', 950: '#0c111d',
        },
        mint: {
          DEFAULT: '#2dd4a8', soft: '#e8faf3', dark: '#087252',
          50: '#e8faf3', 100: '#d0f5e7', 200: '#a3edda',
          300: '#71dfc0', 400: '#45d3ab', 500: '#2dd4a8',
          600: '#18b88c', 700: '#0b8f68', 800: '#087252',
          900: '#075b43', 950: '#033d2c',
        },
        sun: {
          DEFAULT: '#ffd43b', soft: '#fff7d6', dark: '#765700',
          50: '#fffdf0', 100: '#fff7d6', 200: '#ffeda3',
          300: '#ffe066', 400: '#ffd43b', 500: '#f5c518',
          600: '#d6a400', 700: '#a87b00', 800: '#765700',
          900: '#4e3900', 950: '#2e2300',
        },
        error: {
          DEFAULT: '#e5484d', light: '#f87277', dark: '#c92a32',
        },
        surface: {
          DEFAULT: '#ffffff', light: '#f7f8fa', dark: '#f0f2f5', darker: '#e4e7ec',
        },
      },
      fontFamily: {
        sans: ['Inter', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', 'Oxygen', 'Ubuntu', 'sans-serif'],
        mono: ['JetBrains Mono', 'Fira Code', 'Consolas', 'monospace'],
      },
      spacing: {
        navbar: '60px',
        statusbar: '40px',
      },
      backdropBlur: {
        xs: '2px',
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
