/**
 * Liquid Glass Optical Engine for TG-Vault (`[data-background="glass"]`).
 *
 * Faithfully adapts the optical principles of 0kzh/glisse (Apple Liquid Glass for the web):
 * 1. High-DPI SDF specular rim lighting (`bezel` 45°/225° directional rim + `0.5px` optical edge,
 *    and `along` macOS Tahoe top/bottom field lip + soft inner glow), cached via 9-slice SVG tiles.
 * 2. Snell's law squircle bezel refraction (`n = 1.5`) with 3-channel RGB chromatic dispersion
 *    via shared `<svg><defs><filter>` graphs on live Chromium backdrops within a frame-safe area budget.
 * 3. Automatic `glassUnder` nesting detection (`data-lg-within`) so controls inside glass panels
 *    render as crisp translucent layers rather than stacking muddy nested `backdrop-filter` passes.
 * 4. Scroll-under-chrome state (`data-scrolled`) and passive pointer specular coordinates (`--tv-lg-x/y`).
 *
 * Completely dormant when `data-background !== "glass"` or reduced transparency / high contrast is active.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Maximum surface area (in CSS px²) that applies live SVG backdrop refraction in Chromium. */
const VAST_AREA = 92_000;
const RIM_WIDTH = 1.24;
const EDGE_WIDTH = 0.5;
const GLOW = 0.31;
const GLOW_FALL = 2.1;
const GLOW_REACH = 7;
const SLICE_PAST = 3;
const SLICE_BETWEEN = 2;
const RESIZE_SETTLE_MS = 120;
const MAX_RIM_CACHE = 96;
const MAX_FILTER_CACHE = 48;

type Colour = readonly [number, number, number, number];
type RimMode = 'bezel' | 'along';

interface Shape {
    width: number;
    height: number;
    radius: number;
}

interface EncodedLensMaps {
    across: string;
    down: string;
    mask: string;
}

/** Top-level and nested surfaces that receive Liquid Glass optical rims & optional bezel refraction. */
const GLASS_SURFACE_SELECTOR = [
    '.tv-sidebar',
    '.tv-topbar',
    '.tv-panel',
    '.tv-login-card',
    '.tv-file-card--grid',
    '.tv-folder-card--grid',
    '.tv-files-list',
    '.tv-folders-list',
    '.tv-bulk-toolbar',
    '.about-hero',
    '.about-docs',
    '.about-features',
    '.about-resource',
    '.audit-task-card',
    '.op-channel-card',
    '.st-account',
    '[data-testid="bot-offline-notice"]',
    '.tv-dialog',
    '.tv-popover-menu',
    '.tv-file-popover',
    '.op-floating-queue',
    '.tv-notification',
    '.settings-nav',
    '.tv-theme-switch',
    '.tv-view-toggle',
    '.qb-source-switch',
    '.tv-language',
    '.tv-login-theme',
    '.st-search',
    '.qb-search',
    '.tv-files-search input',
    '.tv-btn-outline',
    '.tv-btn-secondary',
].join(', ');

/** Portaled overlay roots that float above the page rather than sitting inside an ancestor glass card. */
const OVERLAY_PORTAL_SELECTOR = [
    '.tv-dialog',
    '.tv-popover-menu',
    '.tv-file-popover',
    '.op-floating-queue',
    '.tv-notification',
].join(', ');

/** Interactive glass controls/cards that respond to pointer position with radial specular illumination. */
const INTERACTIVE_GLASS_SELECTOR = [
    '.tv-btn',
    '.op-drop-choose',
    '.tv-login-submit',
    '.tv-nav-link',
    '.settings-nav__item',
    '.settings-appearance-options button',
    '.tv-theme-switch button',
    '.tv-view-toggle button',
    '.tv-file-type-options > button',
    '.tv-files-sort > button',
    '.tv-menu-item',
    '.tv-file-popover > button',
    '.tv-file-card--grid',
    '.tv-folder-card--grid',
    '.about-resource',
    '.op-quick-filter',
    '.op-channel-card',
    '.st-provider-picker > button',
].join(', ');

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Signed distance to a rounded rectangle centered at origin; negative inside. */
function sdfRoundedRect(x: number, y: number, halfWidth: number, halfHeight: number, radius: number): number {
    const qx = Math.abs(x) - halfWidth + radius;
    const qy = Math.abs(y) - halfHeight + radius;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
}

/** Precomputed 256-sample Snell's law refraction curve over a squircle bezel (`n = 1.5`). */
const BEZEL_CURVE = (() => {
    const samples = new Float32Array(256);
    let maxSample = 0;
    for (let i = 0; i < samples.length; i++) {
        const t = Math.max(0.004, i / (samples.length - 1));
        const surface = (1 - (1 - t) ** 4) ** 0.25;
        const incident = Math.atan((1 - t) ** 3 / surface ** 3);
        const refracted = Math.asin(Math.sin(incident) / 1.5);
        samples[i] = Math.tan(incident - refracted) * (0.6 + surface);
        if (samples[i] > maxSample) maxSample = samples[i];
    }
    for (let i = 0; i < samples.length; i++) {
        samples[i] = maxSample > 0 ? samples[i] / maxSample : 0;
    }
    return samples;
})();

function sampleBezel(t: number): number {
    const at = clamp(t, 0, 1) * (BEZEL_CURVE.length - 1);
    const lower = Math.floor(at);
    const a = BEZEL_CURVE[lower] ?? 0;
    const b = BEZEL_CURVE[Math.min(lower + 1, BEZEL_CURVE.length - 1)] ?? 0;
    return a + (b - a) * (at - lower);
}

function createSvgElement(name: string, attributes: Record<string, string | number>): SVGElement {
    const el = document.createElementNS(SVG_NS, name);
    for (const [key, value] of Object.entries(attributes)) {
        el.setAttribute(key, String(value));
    }
    return el;
}

let sharedDefs: SVGDefsElement | null = null;
let sharedSvgRoot: SVGElement | null = null;

function ensureDefs(): SVGDefsElement {
    if (sharedDefs?.isConnected) return sharedDefs;
    const root = createSvgElement('svg', { width: 0, height: 0, 'aria-hidden': 'true' });
    root.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;opacity:0';
    const defs = createSvgElement('defs', {}) as SVGDefsElement;
    root.append(defs);
    document.body.append(root);
    sharedSvgRoot = root;
    sharedDefs = defs;
    return defs;
}

let colourCtx: CanvasRenderingContext2D | null | undefined;
const parsedColours = new Map<string, Colour>();

function parseCssColour(colour: string): Colour {
    const key = colour.trim();
    if (!key || key === 'transparent') return [0, 0, 0, 0];
    const cached = parsedColours.get(key);
    if (cached) return cached;
    if (colourCtx === undefined) {
        const c = document.createElement('canvas');
        c.width = 1;
        c.height = 1;
        colourCtx = c.getContext('2d', { willReadFrequently: true });
    }
    if (!colourCtx) return [0, 0, 0, 0];
    colourCtx.clearRect(0, 0, 1, 1);
    colourCtx.fillStyle = '#0000';
    colourCtx.fillStyle = key;
    colourCtx.fillRect(0, 0, 1, 1);
    const data = colourCtx.getImageData(0, 0, 1, 1).data;
    const result: Colour = [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, (data[3] ?? 0) / 255];
    if (parsedColours.size >= 64) parsedColours.clear();
    parsedColours.set(key, result);
    return result;
}

/** Draws iOS 26 directional 45°/225° specular rim over 0.5px edge line. */
function buildBezelRimData(
    { width, height, radius }: Shape,
    shine: number,
    density: number,
    edge: Colour,
): { columns: number; rows: number; data: Uint8ClampedArray } {
    const columns = Math.max(1, Math.round(width * density));
    const rows = Math.max(1, Math.round(height * density));
    const data = new Uint8ClampedArray(columns * rows * 4);
    const halfWidth = width / 2;
    const halfHeight = height / 2;
    const corner = clamp(radius, 0, Math.min(halfWidth, halfHeight));
    const half = 0.5 / density;
    const band = 2 * RIM_WIDTH + 2 / density;

    for (let row = 0; row < rows; row++) {
        const y = ((row + 0.5) / rows) * height - halfHeight;
        const down = halfHeight - Math.abs(y);
        const inner = down > band ? halfWidth - Math.max(band, down < corner ? corner : 0) : 0;
        const from = inner > 0 ? Math.ceil(((halfWidth - inner) / width) * columns) : columns;
        const to = columns - from;
        for (let column = 0; column < columns; column++) {
            if (column === from && to > from) column = to;
            const x = ((column + 0.5) / columns) * width - halfWidth;
            const depth = -sdfRoundedRect(x, y, halfWidth, halfHeight, corner);
            if (depth < -half || depth > 2 * RIM_WIDTH) continue;

            const qx = Math.abs(x) - halfWidth + corner;
            const qy = Math.abs(y) - halfHeight + corner;
            let nx = 0;
            let ny = 0;
            if (qx > 0 && qy > 0) {
                const len = Math.hypot(qx, qy);
                nx = (Math.sign(x) * qx) / len;
                ny = (Math.sign(y) * qy) / len;
            } else if (qx > qy) {
                nx = Math.sign(x);
            } else {
                ny = Math.sign(y);
            }

            const facing = Math.abs(nx + ny);
            const along = Math.max(0, depth) / (RIM_WIDTH * Math.sqrt(Math.max(1, facing)));
            const cover = clamp((depth + half) * density, 0, 1);
            const lined = clamp((Math.min(EDGE_WIDTH, depth + half) - Math.max(0, depth - half)) * density, 0, 1);
            const light = along < 1 ? shine * Math.min(1, facing) ** 1.5 * (1 - along ** 1.5) * cover : 0;
            const line = edge[3] * lined * (1 - light);
            const alpha = light + line;
            if (alpha <= 0) continue;

            const idx = (row * columns + column) * 4;
            data[idx] = Math.round((255 * light + edge[0] * line) / alpha);
            data[idx + 1] = Math.round((255 * light + edge[1] * line) / alpha);
            data[idx + 2] = Math.round((255 * light + edge[2] * line) / alpha);
            data[idx + 3] = Math.round(255 * clamp(alpha, 0, 1));
        }
    }
    return { columns, rows, data };
}

/** Draws macOS Tahoe top/bottom field specular lip + soft 7px inner glow. */
function buildAlongRimData(
    { width, height, radius }: Shape,
    shine: number,
    density: number,
): { columns: number; rows: number; data: Uint8ClampedArray } {
    const columns = Math.max(1, Math.round(width * density));
    const rows = Math.max(1, Math.round(height * density));
    const data = new Uint8ClampedArray(columns * rows * 4);
    const halfWidth = width / 2;
    const halfHeight = height / 2;
    const corner = clamp(radius, 0, Math.min(halfWidth, halfHeight));
    const half = 0.5 / density;
    const band = GLOW_REACH + 2 / density;

    for (let row = 0; row < rows; row++) {
        const y = ((row + 0.5) / rows) * height - halfHeight;
        if (halfHeight - Math.abs(y) > band) continue;
        for (let column = 0; column < columns; column++) {
            const x = ((column + 0.5) / columns) * width - halfWidth;
            const depth = -sdfRoundedRect(x, y, halfWidth, halfHeight, corner);
            if (depth < -half || depth > GLOW_REACH) continue;

            const qx = Math.abs(x) - halfWidth + corner;
            const qy = Math.abs(y) - halfHeight + corner;
            const facing = qx > 0 && qy > 0 ? qy / Math.hypot(qx, qy) : qx > qy ? 0 : 1;
            if (facing <= 0) continue;

            const inside = Math.max(0, depth);
            const along = inside / RIM_WIDTH;
            const line = along < 1 ? 1 - along ** 1.5 : 0;
            const glow = GLOW * Math.exp(-inside / GLOW_FALL) * (1 - inside / GLOW_REACH);
            const alpha = shine * facing ** 3 * Math.max(line, glow) * clamp((depth + half) * density, 0, 1);
            if (alpha <= 0) continue;

            const idx = (row * columns + column) * 4;
            data[idx] = 255;
            data[idx + 1] = 255;
            data[idx + 2] = 255;
            data[idx + 3] = Math.round(255 * clamp(alpha, 0, 1));
        }
    }
    return { columns, rows, data };
}

const rimTileCache = new Map<string, string>();

function getRimPicture(shape: Shape, shine: number, mode: RimMode, edge: Colour, density: number): string | undefined {
    const key = [
        shape.width,
        shape.height,
        shape.radius,
        shine.toFixed(3),
        mode,
        mode === 'bezel' ? edge.join(',') : 'along',
        density,
    ].join('|');
    const cached = rimTileCache.get(key);
    if (cached) {
        rimTileCache.delete(key);
        rimTileCache.set(key, cached);
        return cached;
    }

    const { columns, rows, data } =
        mode === 'bezel' ? buildBezelRimData(shape, shine, density, edge) : buildAlongRimData(shape, shine, density);
    const canvas = document.createElement('canvas');
    canvas.width = columns;
    canvas.height = rows;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    const img = ctx.createImageData(columns, rows);
    img.data.set(data);
    ctx.putImageData(img, 0, 0);
    const url = canvas.toDataURL();
    if (rimTileCache.size >= MAX_RIM_CACHE) {
        const oldest = rimTileCache.keys().next().value;
        if (oldest !== undefined) rimTileCache.delete(oldest);
    }
    rimTileCache.set(key, url);
    return url;
}

/**
 * Generates an exact specular rim URL for `shape`, reusing a compact 9-slice tile
 * whenever `width` or `height` exceeds the corner + glow span.
 */
function buildSlicedRimUrl(shape: Shape, shine: number, mode: RimMode, edge: Colour, density: number): string | undefined {
    const corner = clamp(shape.radius, 0, Math.min(shape.width, shape.height) / 2);
    const past = mode === 'bezel' ? SLICE_PAST : GLOW_REACH;
    const maxTileSide = 2 * (corner + past) + SLICE_BETWEEN;
    const wide = shape.width > maxTileSide;
    const tall = shape.height > maxTileSide;
    if (!wide && !tall) {
        return getRimPicture(shape, shine, mode, edge, density);
    }

    const tileShape: Shape = {
        width: wide ? Math.ceil(maxTileSide) : shape.width,
        height: tall ? Math.ceil(maxTileSide) : shape.height,
        radius: corner,
    };
    const picture = getRimPicture(tileShape, shine, mode, edge, density);
    if (!picture) return undefined;

    const segments = (size: number, tiled: number, stretched: boolean): [number, number, number, number][] => {
        const end = stretched ? (tiled - SLICE_BETWEEN) / 2 : size / 2;
        const result: [number, number, number, number][] = [
            [0, end, 0, end],
            [size - end, end, tiled - end, end],
        ];
        if (stretched) result.push([end, size - 2 * end, end, SLICE_BETWEEN]);
        return result;
    };

    let pieces = '';
    for (const [x, w, fromX, ofX] of segments(shape.width, tileShape.width, wide)) {
        for (const [y, h, fromY, ofY] of segments(shape.height, tileShape.height, tall)) {
            if (w <= 0 || h <= 0) continue;
            pieces += `<svg x='${x}' y='${y}' width='${w}' height='${h}' viewBox='${fromX} ${fromY} ${ofX} ${ofY}' preserveAspectRatio='none'><use href='#t'/></svg>`;
        }
    }

    return (
        'data:image/svg+xml,' +
        encodeURIComponent(
            `<svg xmlns='http://www.w3.org/2000/svg' width='${shape.width}' height='${shape.height}'>` +
                `<defs><image id='t' width='${tileShape.width}' height='${tileShape.height}' preserveAspectRatio='none' href='${picture}'/></defs>` +
                `${pieces}</svg>`,
        )
    );
}

const lensMapCache = new Map<string, EncodedLensMaps>();
const backdropFilterCache = new Map<string, { id: string; node: SVGElement }>();
let filterSerial = 0;

function supportsBackdropSvgFilter(): boolean {
    return typeof navigator !== 'undefined' && /Chrom(?:e|ium)\//.test(navigator.userAgent);
}

function getBezelDepth(shape: Shape): number {
    return Math.min(0.28 * Math.min(shape.width, shape.height), 28);
}

function encodeBezelMaps(shape: Shape, density: number): EncodedLensMaps | null {
    const key = `${shape.width}|${shape.height}|${shape.radius}|${density}`;
    const cached = lensMapCache.get(key);
    if (cached) return cached;

    const columns = Math.max(1, Math.round(shape.width * density));
    const rows = Math.max(1, Math.round(shape.height * density));
    const across = new Uint8ClampedArray(columns * rows * 4);
    const down = new Uint8ClampedArray(columns * rows * 4);
    const mask = new Uint8ClampedArray(columns * rows * 4);

    const halfWidth = shape.width / 2;
    const halfHeight = shape.height / 2;
    const radius = clamp(shape.radius, 0, Math.min(halfWidth, halfHeight));
    const depth = getBezelDepth(shape);
    const round = clamp(Math.max(radius, depth), 0, Math.min(halfWidth, halfHeight));

    const writeGrey = (buf: Uint8ClampedArray, idx: number, value: number, alpha = 255) => {
        buf[idx] = value;
        buf[idx + 1] = value;
        buf[idx + 2] = value;
        buf[idx + 3] = alpha;
    };

    for (let row = 0; row < rows; row++) {
        const y = ((row + 0.5) / rows) * shape.height - halfHeight;
        for (let column = 0; column < columns; column++) {
            const idx = (row * columns + column) * 4;
            const x = ((column + 0.5) / columns) * shape.width - halfWidth;
            const edge = sdfRoundedRect(x, y, halfWidth, halfHeight, radius);

            if (edge >= 0 || depth <= 0 || -edge >= depth) {
                writeGrey(across, idx, 128);
                writeGrey(down, idx, 128);
                writeGrey(mask, idx, 128, 0);
                continue;
            }

            const qx = Math.abs(x) - halfWidth + round;
            const qy = Math.abs(y) - halfHeight + round;
            let px = 0;
            let py = 0;
            if (qx > 0 && qy > 0) {
                const len = Math.hypot(qx, qy);
                px = (Math.sign(x) * qx) / len;
                py = (Math.sign(y) * qy) / len;
            } else if (qx > qy) {
                px = Math.sign(x);
            } else {
                py = Math.sign(y);
            }

            const falloff = sampleBezel(-edge / depth);
            const activeAlpha = Math.round(255 * Math.min(1, falloff * 20, -edge));
            writeGrey(across, idx, Math.round((0.5 - 0.5 * px * falloff) * 255));
            writeGrey(down, idx, Math.round((0.5 - 0.5 * py * falloff) * 255));
            writeGrey(mask, idx, 255, activeAlpha);
        }
    }

    const canvas = document.createElement('canvas');
    canvas.width = columns;
    canvas.height = rows;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const image = ctx.createImageData(columns, rows);
    const toPng = (buf: Uint8ClampedArray) => {
        image.data.set(buf);
        ctx.putImageData(image, 0, 0);
        return canvas.toDataURL();
    };

    const encoded: EncodedLensMaps = {
        across: toPng(across),
        down: toPng(down),
        mask: toPng(mask),
    };
    if (lensMapCache.size >= MAX_FILTER_CACHE) {
        const oldest = lensMapCache.keys().next().value;
        if (oldest !== undefined) lensMapCache.delete(oldest);
    }
    lensMapCache.set(key, encoded);
    return encoded;
}

/** Builds or retrieves a cached Chromium SVG backdrop refraction + chromatic dispersion filter. */
function getBackdropRefractionFilterId(shape: Shape, strength: number, dispersion: number): string | null {
    const density = Math.min(window.devicePixelRatio || 1, 2);
    const depth = getBezelDepth(shape);
    const reach = strength * depth;
    if (reach < 0.5) return null;

    const key = `${shape.width}|${shape.height}|${shape.radius}|${density}|${reach.toFixed(2)}|${dispersion.toFixed(2)}`;
    const existing = backdropFilterCache.get(key);
    if (existing && existing.node.isConnected) {
        backdropFilterCache.delete(key);
        backdropFilterCache.set(key, existing);
        return existing.id;
    }

    const maps = encodeBezelMaps(shape, density);
    if (!maps) return null;

    const id = `tv-lg-refract-${++filterSerial}`;
    const box = { x: 0, y: 0, width: shape.width, height: shape.height };
    const filter = createSvgElement('filter', {
        id,
        ...box,
        filterUnits: 'userSpaceOnUse',
        primitiveUnits: 'userSpaceOnUse',
        'color-interpolation-filters': 'sRGB',
    });

    filter.append(
        createSvgElement('feImage', { href: maps.across, ...box, preserveAspectRatio: 'none', result: 'across' }),
        createSvgElement('feImage', { href: maps.down, ...box, preserveAspectRatio: 'none', result: 'down' }),
        createSvgElement('feImage', { href: maps.mask, ...box, preserveAspectRatio: 'none', result: 'raw' }),
        createSvgElement('feFlood', { 'flood-color': 'rgb(128, 128, 128)', result: 'neutral' }),
    );

    for (const axis of ['across', 'down'] as const) {
        const half = createSvgElement('feComponentTransfer', { in: `${axis}-grey`, result: `${axis}-pull` });
        half.append(createSvgElement('feFuncA', { type: 'linear', slope: 0, intercept: 0.5 }));
        filter.append(
            createSvgElement('feComposite', { in: axis, in2: 'neutral', operator: 'over', result: `${axis}-grey` }),
            half,
        );
    }

    const channels = [
        ['1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 0.3333 0', 1 + 0.2 * dispersion],
        ['0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 0.3333 0', 1 + 0.1 * dispersion],
        ['0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 0.3333 0', 1],
    ] as const;

    channels.forEach(([matrixValues, factor], index) => {
        const scale = (reach * factor).toFixed(2);
        filter.append(
            createSvgElement('feDisplacementMap', {
                in: 'SourceGraphic',
                in2: 'across-pull',
                scale,
                xChannelSelector: 'R',
                yChannelSelector: 'A',
                ...box,
                result: `ax-${index}`,
            }),
            createSvgElement('feDisplacementMap', {
                in: `ax-${index}`,
                in2: 'down-pull',
                scale,
                xChannelSelector: 'A',
                yChannelSelector: 'R',
                result: `ray-${index}`,
            }),
            createSvgElement('feColorMatrix', {
                in: `ray-${index}`,
                type: 'matrix',
                values: matrixValues,
                result: `ch-${index}`,
            }),
        );
    });

    filter.append(
        createSvgElement('feComposite', { in: 'ch-0', in2: 'ch-1', operator: 'arithmetic', k2: 1, k3: 1, result: 'ch-01' }),
        createSvgElement('feComposite', { in: 'ch-01', in2: 'ch-2', operator: 'arithmetic', k2: 1, k3: 1, result: 'spread' }),
        createSvgElement('feColorMatrix', {
            in: 'spread',
            type: 'matrix',
            values: '3 0 0 0 0  0 3 0 0 0  0 0 3 0 0  0 0 0 1 0',
            result: 'bent',
        }),
        createSvgElement('feComposite', { in: 'bent', in2: 'raw', operator: 'in', result: 'inside' }),
        createSvgElement('feComposite', { in: 'SourceGraphic', in2: 'raw', operator: 'out', result: 'outside' }),
        createSvgElement('feComposite', { in: 'inside', in2: 'outside', operator: 'arithmetic', k2: 1, k3: 1 }),
    );

    if (backdropFilterCache.size >= MAX_FILTER_CACHE) {
        const oldestKey = backdropFilterCache.keys().next().value;
        if (oldestKey !== undefined) {
            backdropFilterCache.get(oldestKey)?.node.remove();
            backdropFilterCache.delete(oldestKey);
        }
    }

    ensureDefs().append(filter);
    backdropFilterCache.set(key, { id, node: filter });
    return id;
}

function readShape(element: HTMLElement, style: CSSStyleDeclaration): Shape | null {
    const width = Math.round(element.offsetWidth);
    const height = Math.round(element.offsetHeight);
    if (width < 4 || height < 4) return null;
    const rawCorner = style.borderTopLeftRadius;
    const parsed = rawCorner.endsWith('%')
        ? (Math.min(width, height) * parseFloat(rawCorner)) / 100
        : parseFloat(rawCorner) || 0;
    const radius = clamp(Math.round(parsed * 2) / 2, 0, Math.min(width, height) / 2);
    return { width, height, radius };
}

function findGlassAncestor(element: HTMLElement): HTMLElement | null {
    if (element.matches(OVERLAY_PORTAL_SELECTOR)) return null;
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
        if (parent.hasAttribute('data-lg-surface')) return parent;
        if (parent.matches(OVERLAY_PORTAL_SELECTOR)) return null;
    }
    return null;
}

function scheduleIdle(callback: () => void): () => void {
    if (typeof window.requestIdleCallback === 'function') {
        const id = window.requestIdleCallback(callback, { timeout: 400 });
        return () => window.cancelIdleCallback(id);
    }
    const timer = window.setTimeout(callback, 40);
    return () => window.clearTimeout(timer);
}

interface SurfaceEntry {
    visible: boolean;
    fittedWidth: number;
    fittedHeight: number;
    settleTimer: number;
    cancelIdle?: () => void;
}

class LiquidGlassController {
    private active = false;
    private surfaces = new Map<HTMLElement, SurfaceEntry>();
    private resizeObserver: ResizeObserver | null = null;
    private mutationObserver: MutationObserver | null = null;
    private mutationFrame = 0;
    private visibilityObserver: IntersectionObserver | null = null;
    private scrollTarget: HTMLElement | null = null;
    private pointerTarget: HTMLElement | null = null;
    private pressedTarget: HTMLElement | null = null;

    sync(): void {
        if (typeof window === 'undefined' || typeof document === 'undefined') return;
        const root = document.documentElement;
        const reduced = window.matchMedia?.('(prefers-reduced-transparency: reduce), (prefers-contrast: more)').matches ?? false;
        const shouldActivate = root.dataset.background === 'glass' && !reduced;

        if (shouldActivate && !this.active) {
            this.start();
        } else if (!shouldActivate && this.active) {
            this.stop();
        } else if (this.active) {
            this.repaintAll();
        }
    }

    private start(): void {
        this.active = true;
        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(entries => {
                for (const record of entries) {
                    if (record.target instanceof HTMLElement) {
                        this.onSurfaceResize(record.target);
                    }
                }
            });
        }

        if (typeof IntersectionObserver !== 'undefined') {
            this.visibilityObserver = new IntersectionObserver(records => {
                for (const record of records) {
                    const element = record.target as HTMLElement;
                    const entry = this.surfaces.get(element);
                    if (!entry || entry.visible === record.isIntersecting) continue;
                    entry.visible = record.isIntersecting;
                    if (entry.visible) {
                        this.observeVisibleSurface(element);
                    } else {
                        this.resizeObserver?.unobserve(element);
                        window.clearTimeout(entry.settleTimer);
                        entry.cancelIdle?.();
                    }
                }
            }, { rootMargin: '120px' });
        }

        this.mutationObserver = new MutationObserver(records => {
            // Generated SVG filter graphs and text updates cannot introduce HTML surfaces.
            if (!records.some(record => record.type === 'attributes'
                ? record.target instanceof HTMLElement
                : Array.from(record.addedNodes).some(node => node instanceof HTMLElement)
                    || Array.from(record.removedNodes).some(node => node instanceof HTMLElement))) return;
            if (this.mutationFrame) return;
            this.mutationFrame = window.requestAnimationFrame(() => {
                this.mutationFrame = 0;
                if (!this.active) return;
                this.scanDocument();
                this.bindMainScroll();
            });
        });
        this.mutationObserver.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class', 'hidden'],
        });

        window.addEventListener('pointermove', this.handlePointerMove, { passive: true });
        window.addEventListener('pointerdown', this.handlePointerDown, { passive: true });
        window.addEventListener('pointerup', this.handlePointerUp, { passive: true });
        window.addEventListener('pointercancel', this.handlePointerUp, { passive: true });

        this.scanDocument();
        this.bindMainScroll();
    }

    private stop(): void {
        this.active = false;
        if (this.mutationFrame) {
            window.cancelAnimationFrame(this.mutationFrame);
            this.mutationFrame = 0;
        }
        this.mutationObserver?.disconnect();
        this.mutationObserver = null;
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.visibilityObserver?.disconnect();
        this.visibilityObserver = null;

        window.removeEventListener('pointermove', this.handlePointerMove);
        window.removeEventListener('pointerdown', this.handlePointerDown);
        window.removeEventListener('pointerup', this.handlePointerUp);
        window.removeEventListener('pointercancel', this.handlePointerUp);

        this.unbindMainScroll();
        this.clearPointerState();

        for (const [element, entry] of this.surfaces) {
            window.clearTimeout(entry.settleTimer);
            entry.cancelIdle?.();
            this.cleanSurface(element);
        }
        this.surfaces.clear();
        sharedSvgRoot?.remove();
        sharedSvgRoot = null;
        sharedDefs = null;
        backdropFilterCache.clear();
    }

    private scanDocument(): void {
        for (const [element, entry] of this.surfaces) {
            if (!element.isConnected || !element.matches(GLASS_SURFACE_SELECTOR)) {
                window.clearTimeout(entry.settleTimer);
                entry.cancelIdle?.();
                this.resizeObserver?.unobserve(element);
                this.visibilityObserver?.unobserve(element);
                this.cleanSurface(element);
                this.surfaces.delete(element);
            }
        }

        const candidates = document.querySelectorAll<HTMLElement>(GLASS_SURFACE_SELECTOR);
        // Mark `data-lg-surface` in a first pass so `findGlassAncestor` sees every registered surface.
        candidates.forEach(el => { if (!this.surfaces.has(el)) el.setAttribute('data-lg-surface', ''); });

        candidates.forEach(el => {
            const within = Boolean(findGlassAncestor(el));
            el.toggleAttribute('data-lg-within', within);
            if (!this.surfaces.has(el)) {
                // Scrolling surfaces use CSS tint and edge lighting over the fixed wallpaper.
                // Keep their nesting markers for controls, and fit live optics only on chrome and overlays.
                const scrolling = el.closest('.tv-main-scroll') !== null;
                this.surfaces.set(el, { visible: !scrolling && !this.visibilityObserver, fittedWidth: 0, fittedHeight: 0, settleTimer: 0 });
                if (scrolling) return;
                if (this.visibilityObserver) this.visibilityObserver.observe(el);
                else this.observeVisibleSurface(el);
            }
        });
    }

    private observeVisibleSurface(element: HTMLElement): void {
        if (this.resizeObserver) this.resizeObserver.observe(element);
        else this.onSurfaceResize(element);
    }

    private repaintAll(): void {
        this.scanDocument();
        for (const [el, entry] of this.surfaces) {
            if (!entry.visible) continue;
            this.paintRim(el);
            this.scheduleRefractionFit(el);
        }
    }

    private onSurfaceResize(element: HTMLElement): void {
        const entry = this.surfaces.get(element);
        if (!entry || !this.active) return;

        this.paintRim(element);

        if (
            entry.fittedWidth > 0 &&
            (element.offsetWidth > entry.fittedWidth + 1 || element.offsetHeight > entry.fittedHeight + 1)
        ) {
            element.style.removeProperty('--tv-lg-filter');
            entry.fittedWidth = 0;
            entry.fittedHeight = 0;
        }

        this.scheduleRefractionFit(element);
    }

    private paintRim(element: HTMLElement): void {
        const style = window.getComputedStyle(element);
        const shape = readShape(element, style);
        if (!shape) return;

        const modeRaw = style.getPropertyValue('--tv-lg-rim-lit').trim();
        const mode: RimMode = modeRaw === 'along' ? 'along' : 'bezel';
        const shineVal = parseFloat(style.getPropertyValue('--tv-lg-rim-shine'));
        const shine = Number.isFinite(shineVal) ? clamp(shineVal, 0, 1) : 0.3;
        if (shine <= 0.005) {
            element.style.removeProperty('--tv-lg-rim');
            element.removeAttribute('data-lg-rim');
            return;
        }

        const edge = mode === 'bezel' ? parseCssColour(style.getPropertyValue('--tv-lg-edge')) : ([0, 0, 0, 0] as const);
        const density = Math.min(window.devicePixelRatio || 1, 3);
        const url = buildSlicedRimUrl(shape, shine, mode, edge, density);
        if (!url) return;

        const value = `url("${url}")`;
        if (element.style.getPropertyValue('--tv-lg-rim') !== value) {
            element.style.setProperty('--tv-lg-rim', value);
        }
        element.setAttribute('data-lg-rim', mode);
    }

    private scheduleRefractionFit(element: HTMLElement): void {
        const entry = this.surfaces.get(element);
        if (!entry) return;

        window.clearTimeout(entry.settleTimer);
        entry.cancelIdle?.();
        entry.cancelIdle = undefined;

        if (!supportsBackdropSvgFilter()) {
            element.style.removeProperty('--tv-lg-filter');
            return;
        }

        entry.settleTimer = window.setTimeout(() => {
            entry.cancelIdle = scheduleIdle(() => {
                if (!this.active || !element.isConnected || !entry.visible) return;
                this.fitRefraction(element, entry);
            });
        }, RESIZE_SETTLE_MS);
    }

    private fitRefraction(element: HTMLElement, entry: SurfaceEntry): void {
        if (
            element.hasAttribute('data-lg-within') ||
            element.closest('[data-glisse-refraction="off"], [data-lg-refraction="off"]')
        ) {
            element.style.removeProperty('--tv-lg-filter');
            entry.fittedWidth = 0;
            entry.fittedHeight = 0;
            return;
        }

        const style = window.getComputedStyle(element);
        if (style.getPropertyValue('--tv-lg-refract').trim() === 'none') {
            element.style.removeProperty('--tv-lg-filter');
            entry.fittedWidth = 0;
            entry.fittedHeight = 0;
            return;
        }

        const shape = readShape(element, style);
        if (!shape || shape.width * shape.height > VAST_AREA) {
            element.style.removeProperty('--tv-lg-filter');
            entry.fittedWidth = 0;
            entry.fittedHeight = 0;
            return;
        }

        const strengthVal = parseFloat(style.getPropertyValue('--tv-lg-bend'));
        const strength = Number.isFinite(strengthVal) ? strengthVal : 1.45;
        const dispVal = parseFloat(style.getPropertyValue('--tv-lg-dispersion'));
        const dispersion = Number.isFinite(dispVal) ? Math.max(0, dispVal) : 0.55;

        const filterId = getBackdropRefractionFilterId(shape, strength, dispersion);
        if (!filterId) {
            element.style.removeProperty('--tv-lg-filter');
            return;
        }

        entry.fittedWidth = shape.width;
        entry.fittedHeight = shape.height;
        element.style.setProperty('--tv-lg-filter', `url("#${filterId}") var(--tv-lg-finish)`);
    }

    private cleanSurface(element: HTMLElement): void {
        element.removeAttribute('data-lg-surface');
        element.removeAttribute('data-lg-within');
        element.removeAttribute('data-lg-rim');
        element.style.removeProperty('--tv-lg-rim');
        element.style.removeProperty('--tv-lg-filter');
    }

    private bindMainScroll(): void {
        const nextScroll = document.querySelector<HTMLElement>('.tv-main-scroll');
        if (nextScroll === this.scrollTarget) return;
        this.unbindMainScroll();
        if (!nextScroll) return;
        this.scrollTarget = nextScroll;
        nextScroll.addEventListener('scroll', this.handleScroll, { passive: true });
        nextScroll.closest('.tv-workspace')?.toggleAttribute('data-lg-scrolled', nextScroll.scrollTop > 8);
    }

    private unbindMainScroll(): void {
        if (!this.scrollTarget) return;
        this.scrollTarget.removeEventListener('scroll', this.handleScroll);
        this.scrollTarget.closest('.tv-workspace')?.removeAttribute('data-lg-scrolled');
        this.scrollTarget = null;
    }

    private handleScroll = (): void => {
        if (!this.scrollTarget) return;
        const workspace = this.scrollTarget.closest('.tv-workspace');
        if (!workspace) return;
        workspace.toggleAttribute('data-lg-scrolled', this.scrollTarget.scrollTop > 8);
    };

    private handlePointerMove = (event: PointerEvent): void => {
        if (event.pointerType === 'touch') return;
        const target =
            this.pressedTarget ??
            (event.target instanceof Element ? event.target.closest<HTMLElement>(INTERACTIVE_GLASS_SELECTOR) : null);
        if (target !== this.pointerTarget && !this.pressedTarget) {
            this.pointerTarget?.style.removeProperty('--tv-lg-x');
            this.pointerTarget?.style.removeProperty('--tv-lg-y');
            this.pointerTarget = target;
        }
        const active = this.pressedTarget ?? this.pointerTarget;
        if (!active) return;
        const rect = active.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        active.style.setProperty('--tv-lg-x', `${(((event.clientX - rect.left) / rect.width) * 100).toFixed(1)}%`);
        active.style.setProperty('--tv-lg-y', `${(((event.clientY - rect.top) / rect.height) * 100).toFixed(1)}%`);
    };

    private handlePointerDown = (event: PointerEvent): void => {
        if (event.button !== 0 || !(event.target instanceof Element)) return;
        const target = event.target.closest<HTMLElement>(INTERACTIVE_GLASS_SELECTOR);
        if (!target || target.matches(':disabled, [aria-disabled="true"]')) return;
        this.pressedTarget = target;
        target.setAttribute('data-lg-pressed', '');
        const rect = target.getBoundingClientRect();
        if (rect.width && rect.height) {
            target.style.setProperty('--tv-lg-x', `${(((event.clientX - rect.left) / rect.width) * 100).toFixed(1)}%`);
            target.style.setProperty('--tv-lg-y', `${(((event.clientY - rect.top) / rect.height) * 100).toFixed(1)}%`);
        }
    };

    private handlePointerUp = (): void => {
        if (!this.pressedTarget) return;
        this.pressedTarget.removeAttribute('data-lg-pressed');
        this.pressedTarget = null;
    };

    private clearPointerState(): void {
        this.pointerTarget?.style.removeProperty('--tv-lg-x');
        this.pointerTarget?.style.removeProperty('--tv-lg-y');
        this.pressedTarget?.removeAttribute('data-lg-pressed');
        this.pointerTarget = null;
        this.pressedTarget = null;
    }
}

let controller: LiquidGlassController | undefined;

export function initializeLiquidGlass(): void {
    if (controller) return;
    controller = new LiquidGlassController();
    const refresh = () => controller?.sync();
    const rootObserver = new MutationObserver(refresh);
    rootObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'data-background'],
    });
    window.matchMedia('(prefers-reduced-transparency: reduce)').addEventListener('change', refresh);
    window.matchMedia('(prefers-contrast: more)').addEventListener('change', refresh);
    refresh();
}
