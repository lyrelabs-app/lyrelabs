// lyrelabs.app.ts
import type { LyreLabsAppConfig } from '@lyrelabs/core/pack-sdk';

const siteUrl = 'https://lyrelabs-app.github.io';

export default {
    siteUrl,
    inheritProjectProxies: true,
    airgap: {
        allowedDomains: [],
        inheritPacks: true,
    },
    id: 'lyrelabs',
    title: 'LyreLabs',
    tagline: 'Local-first scientific research workspace',
    ide: {
        fileViewers: {
            svg: 'image',
            tikz: 'tikz',
            bib: 'bibtex',
            drawio: 'drawio',
            md: 'markdown',
        },
    },
    defaultPage: 'explore',
    enabledPlugins: '*',
    defaultTheme: {
        layout: 'lyrelabs-desktop',
        palette: 'ocean-dark',
        system: { light: 'ocean-light', dark: 'ocean-dark' },
        allowMobileAutoSwitch: true,
    },
    capture: {
        languages: ['en', 'de', 'ar', 'zh-CN'],
        screenshotConcurrency: 2,
        width: 1600,
        height: 900,
    },
    branding: {
        tintLogo: true,
        splash: './assets/splash.svg',
        assetsDir: './assets/application',
        icons: {
            faviconSvg: 'favicon.svg',
            icon192: 'icon-192.png',
            icon512: 'icon-512.png',
            logoDark: 'brand-logo-dark.svg',
            logoLight: 'brand-logo-light.svg',
            brandIconDark: 'brand-icon-dark.svg',
            brandIconLight: 'brand-icon-light.svg',
        },
        docs: [
            {
                label: 'Documentation',
                href: `${siteUrl}/docs/lyrelabs/`,
            },
        ],
        footer: {
            links: [],
            poweredByCore: false,
        },
    },
    pwa: {
        themeColor: '#202832',
        backgroundColor: '#171e26',
        startUrl: './',
        scope: './',
        display: 'standalone',
        offlineCacheProfile: 'standard',
    },
    auth: {
        privacyPolicy: {
            version: '1',
            requireConsentForGuest: true,
        },
        modes: {
            fullAccount: true,
            demo: {
                enabled: true,
                seedTemplateId: 'field-laboratory',
                initialViews: {
                    live: { startExploration: true },
                    ide: { project: 'solar-notebook', path: 'observations.ipynb' },
                },
            },
            guest: {
                enabled: true,
                maxSessionMinutes: 1440,
                warningMinutesBeforeExpiry: 10,
                allowUpgradeToAccount: true,
                disabledPlugins: [],
                disabledCapabilities: [],
                maxLocalStorageMB: null,
            },
        },
    },
    userdataProfiles: {
        envPrefix: 'LYRELABS_',
        enableLocalOverrides: true,
        mobileMedia: '(max-width: 768px)',
        default: {
            settings: {
                language: 'auto',
            },
            properties: {},
            secrets: [],
            records: {},
        },
        local: {},
        mobile: {},
        localMobile: {},
    },
    examples: {
        mode: 'combine',
        includePacks: true,
        external: [
            {
                package: '@lyrelabs/examples',
                scopeFilter: '*',
            },
        ],
        dedupeBy: 'error',
    },
    projectScopeDefaults: {
        selectedScopes: [],
        lockScope: false,
    },
    buildExtension: true,
} satisfies LyreLabsAppConfig;
