// debugger
import createDebug from '../utils/debugger';
// eslint-disable-next-line
const debuglog = createDebug('card', 'mini-map');

import { maplibreGL } from '@maplibre/maplibre-gl-leaflet';
import L from 'leaflet';
import 'leaflet-providers/leaflet-providers.js';
import mapstyle from 'leaflet/dist/leaflet.css';
import { css, CSSResultGroup, html, nothing, PropertyValues, TemplateResult, unsafeCSS } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { GPUInitializationError, setWorkerUrl } from 'maplibre-gl';
import maplibreStyle from 'maplibre-gl/dist/maplibre-gl.css';

import { COMPONENT } from '../constants/const';
import { DecoratedMarker } from '../ha/common/map/decorated_marker';
import { showToast } from '../ha/panels/lovelace/toast';
import { Address, MapData, MiniMapConfig } from '../types/config';
import { SECTION } from '../types/section';
import { isSafari, randomHexColor } from '../utils';
import { BaseElement } from '../utils/base-element';
import { _getMapAddress } from '../utils/lovelace/create-map-card';
import { showHaMapDialog } from '../utils/lovelace/show-map-dialog';

export const DEFAULT_HOURS_TO_SHOW = 0;
export const DEFAULT_ZOOM = 14;

export const CARD_MAP_POSITION = ['default', 'top', 'bottom', 'single'] as const;
export type CardMapPosition = (typeof CARD_MAP_POSITION)[number];

const MAP_FILTER: Record<CardMapPosition, string> = {
  default: 'linear-gradient(to bottom, transparent 0%, black 20%, black 80%, transparent 100%)',
  top: 'linear-gradient(to bottom, black 80%, transparent 100%)',
  bottom: 'linear-gradient(to bottom, transparent 5%, black 20%)',
  single: 'linear-gradient(to bottom, transparent 0%, black 0%, black 100%, transparent 100%)',
};

const MARGIN_BLOCK: Record<CardMapPosition, string> = {
  default: 'auto',
  top: 'calc(-1 * var(--vic-card-padding)) auto',
  bottom: 'auto calc(-1 * var(--vic-card-padding))',
  single: `calc(-1 * var(--vic-card-padding))`,
};

// Generate a unified local pointer
const MAPLIBRE_VERSION = '6.7.0';
const cdnWorkerUrl = `https://unpkg.com/maplibre-gl@${MAPLIBRE_VERSION}/dist/maplibre-gl-worker.mjs`;

setWorkerUrl(new URL(cdnWorkerUrl, import.meta.url).toString());

@customElement(COMPONENT.MINI_MAP)
export class MiniMapBox extends BaseElement {
  constructor() {
    super(SECTION.MINI_MAP);
    window.VscMiniMap = this;
  }

  @property({ attribute: false }) public mapConfig!: MiniMapConfig;
  @property({ attribute: 'is-dark', type: Boolean, reflect: true })
  isDark!: boolean;
  @property({ type: String, reflect: true, attribute: 'map-position' }) public mapPosition: CardMapPosition = 'default';
  @state() private mapData?: MapData;

  @state() private map: L.Map | null = null;
  @state() private latLon: L.LatLng | null = null;
  @state() private marker: L.Marker | null = null;

  private _userMarker: DecoratedMarker | null = null;

  @state() private _userLocationActive = false;
  @state() private _addressReady = false;
  @state() private _locateIconVisible = false;
  @state() private _mapInitialized = false;
  @state() private _mapUnavailable = false;

  private resizeObserver?: ResizeObserver;
  private _address: Partial<Address> | null = null;

  private get mapPopup(): boolean {
    return this.mapConfig?.enable_popup || false;
  }

  private get zoom(): number {
    return this.mapConfig?.map_zoom || 14;
  }

  private get useMapTiler(): boolean {
    return !!this.mapConfig.maptiler_api_key;
  }

  private get userLocationEnabled(): boolean {
    return this.mapConfig?.user_location || false;
  }

  private get interactionDisabled(): boolean {
    return this.mapConfig?.disable_interaction || false;
  }

  private get _deviceState(): string {
    const deviceTracker = this.mapConfig.device_tracker!;
    const stateObj = this._hass.states[deviceTracker];
    if (stateObj) {
      return this._hass.formatEntityState(stateObj);
    }
    return '';
  }

  private get _deviceNotInZone(): boolean {
    return this._hass.states[this.mapConfig.device_tracker!]?.state === 'not_home' || false;
  }

  connectedCallback() {
    super.connectedCallback();
    this.resizeObserver = new ResizeObserver(() => {
      this.map?.invalidateSize(false);
    });
    this.updateComplete.then(() => {
      const container = this.shadowRoot?.getElementById('map');
      if (container) {
        // console.log('Observing map container for resize...');
        this.resizeObserver!.observe(container);
      }
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.resizeObserver?.disconnect();
  }

  protected willUpdate(changedProperties: PropertyValues) {
    super.willUpdate(changedProperties);
    if (!this.mapConfig) return;
    if (changedProperties.has('mapConfig') && this.mapConfig) {
      console.log('Map config changed, resetting map...');
      const deviceTracker = this.mapConfig.device_tracker!;
      const stateObj = this._hass.states[deviceTracker];
      if (stateObj) {
        this.mapData = {
          lat: stateObj.attributes.latitude,
          lon: stateObj.attributes.longitude,
        };
        this._addressReady = false;
        this._address = null;
        this._mapInitialized = false;
        this._mapUnavailable = false;
        this.map?.remove();
        this.map = null;
        this.marker = null;
      }
    }
  }

  protected updated(changedProperties: PropertyValues) {
    super.updated(changedProperties);

    if (changedProperties.has('mapData') && this.mapData && this.mapData !== undefined && !this.map) {
      console.log('Map data changed, initializing map...');
      this.initMap();
      if (this.mapConfig?.hide_map_address !== true) {
        this._getAddress();
      }
    }

    if (changedProperties.has('_mapInitialized') && this._mapInitialized) {
      setTimeout(() => {
        if (this.latLon && this.map) {
          console.log('Map initialized, adjusting view...');

          // this.map.invalidateSize();
          this.map.setView(this.latLon, this.zoom);
          if (!this.marker) {
            this.marker = this._createMarker(this.map);
          }
        }
      }, 100);
    }
  }

  protected shouldUpdate(changedProperties: PropertyValues): boolean {
    super.shouldUpdate(changedProperties);
    if (changedProperties.has('_hass') && changedProperties.get('_hass') !== undefined && this.mapData) {
      const { lat, lon } = this.mapData;
      const stateObj = this._hass.states[this.mapConfig.device_tracker!];
      if (stateObj) {
        const { latitude, longitude } = stateObj.attributes;
        if (lat !== latitude || lon !== longitude) {
          console.log('Updating map position...', { newLat: latitude, newLon: longitude });
          // Update map position
          this._addressReady = false;
          this._address = null;
          this.mapData.lat = latitude;
          this.mapData.lon = longitude;
          if (this.map) {
            this.latLon = this._getTargetLatLng(this.map);
            this.marker?.setLatLng([latitude, longitude]);
            this.map.setView(this.latLon, this.zoom);
          }
          this._getAddress();
        }
      }
    }

    return true;
  }

  protected firstUpdated(): void {
    this.mapPosition = this._computeMapPosition();
  }

  private async _getAddress(latLon?: L.LatLngLiteral): Promise<void> {
    let lat: number, lon: number;
    if (latLon) {
      ({ lat, lng: lon } = latLon);
    } else {
      ({ lat, lon } = this.mapData!);
    }

    const address = await _getMapAddress(this.mapConfig, lat, lon);
    // debuglog('Fetched address:', address);
    if (address) {
      this._address = address;
      this._addressReady = true;
    } else if (!this._address) {
      this._addressReady = true;
    }
  }

  private initMap(): void {
    if (this._mapInitialized || this.map) return;
    console.log('Initializing map...');
    const { lat, lon } = this.mapData!;
    const defaultZoom = this.zoom;
    const interactionDisabled = this.interactionDisabled;
    const mapOptions = {
      dragging: !interactionDisabled,
      zoomControl: false,
      scrollWheelZoom: !interactionDisabled,
      doubleClickZoom: !interactionDisabled,
      touchZoom: !interactionDisabled,
      boxZoom: !interactionDisabled,
      keyboard: !interactionDisabled,
      tap: !interactionDisabled,
      zoom: defaultZoom,
    };

    const mapContainer = this.shadowRoot?.getElementById('map') as HTMLElement;
    if (!mapContainer) return;

    const map = L.map(mapContainer, mapOptions).setView([lat, lon]);
    const layer = maplibreGL({ style: 'https://tiles.openfreemap.org/styles/positron' });
    try {
      layer.addTo(map);
    } catch (error) {
      // Leaflet registers move/zoom handlers before onAdd. Remove the entire
      // map, skipping the adapter's onRemove if there is no GL map to dispose.
      if (!layer.getMaplibreMap()) {
        layer.onRemove = () => layer;
      }
      map.remove();
      if (!(error instanceof GPUInitializationError)) throw error;
      this._mapUnavailable = true;
      return;
    }
    this.map = map;
    this.latLon = this._getTargetLatLng(this.map);

    if (interactionDisabled) {
      // Preview mode: the map itself stays non-interactive so it doesn't
      // capture drag/scroll gestures meant for the dashboard. A tap still
      // opens the popup (mirrors the marker's own click handler) when enabled.
      mapContainer.classList.add('interaction-disabled');
      if (this.mapPopup) {
        this.map.on('click', () => {
          this._toggleDialog();
        });
      }
    }

    this.map.on('moveend zoomend', () => {
      // check visibility of marker icon on view
      const bounds = this.map!.getBounds();
      const isMarkerVisible = bounds.contains([lat, lon]);
      this._locateIconVisible = isMarkerVisible;
    });

    if (this.userLocationEnabled) {
      console.log('User location enabled, adding location handlers...');
      this.map.on('locationfound', (e) => {
        this._handleLocationFound(e as L.LocationEvent);
      });
      this.map.on('locationerror', (e: L.ErrorEvent) => {
        console.log(e);
        showToast(this, { message: e.message, duration: 3000, dismissable: true });
        this._userLocationActive = false;
        if (this._userMarker) {
          this._userMarker.remove();
        }
      });
    }

    this._mapInitialized = true;
  }

  private _getTargetLatLng(map: L.Map): L.LatLng {
    console.log('Calculating target LatLng for map centering...');
    const { lat, lon } = this.mapData!;
    const mapSizeSplit = map.getSize().x;
    const targetPoint = map.project([lat, lon], this.zoom).subtract([mapSizeSplit / 5, 3]);
    const targetLatLng = map.unproject(targetPoint, this.zoom);
    return targetLatLng;
  }

  private _addCirclePoint(latLon: L.LatLng, radius: number = 12): L.Circle {
    const color = randomHexColor() || '#30f';
    const circle = L.circle(latLon, {
      color: color,
      fillColor: color,
      fillOpacity: 0.3,
      fillRule: 'evenodd',
      opacity: 0.8,
      radius: radius,
      interactive: false,
    });
    return circle;
  }

  private _handleLocationFound = async (e: L.LocationEvent): Promise<void> => {
    // console.log('User location found:', e);
    if (!this.map) return;

    if (this._userMarker) {
      this._userMarker.remove();
    }

    const circle = this._addCirclePoint(e.latlng, 12);
    const customIcon = L.divIcon({
      html: `<ha-icon icon="mdi:map-marker-radius"></ha-icon>`,
      iconSize: [24, 24],
      className: 'user-location-marker',
    });
    const popupContent = await this._createPopupContent(e.latlng);
    const userMarker = new DecoratedMarker(e.latlng, circle, {
      icon: customIcon,
      interactive: true,
    });
    userMarker.bindPopup(popupContent);
    userMarker.addTo(this.map);
    this._userMarker = userMarker;
    this._userLocationActive = true;
  };

  private _createMarker(map: L.Map): L.Marker {
    const { lat, lon } = this.mapData!;
    const customIcon = L.divIcon({
      className: 'marker',
    });

    // Add marker to map
    const marker = L.marker([lat, lon], { icon: customIcon }).addTo(map);
    // Add event listener to marker
    if (this.mapPopup) {
      marker.on('click', () => {
        this._toggleDialog();
      });
    }

    return marker;
  }

  private _createPopupContent = async (latLon: L.LatLngLiteral): Promise<string> => {
    const { lat, lng: lon } = latLon;
    const address = await _getMapAddress(this.mapConfig, lat, lon);
    if (address) {
      return `<b>You are here</b><br>${address.streetName || ''}<br>${address.sublocality || ''} ${address.city || ''}`;
    }
    return `<b>You are here</b><br>Lat: ${lat.toFixed(5)}, Lon: ${lon.toFixed(5)}`;
  };

  private resetMap() {
    if (!this.map || !this.latLon) return;
    this.map.flyTo(this.latLon, this.zoom);
  }

  private _handleUserLocate(): void {
    if (!this.map) return;
    if (this._userLocationActive) {
      this._userLocationActive = false;
      this._userMarker?.remove();
      this.resetMap();
    } else {
      this.map.locate({ setView: true, maxZoom: this.zoom });
    }
  }

  protected render(): TemplateResult {
    return html`
      <div class="map-wrapper" ?safari=${isSafari}>
        <div id="overlay-container">
          ${this._mapUnavailable
            ? this._renderMapFallback()
            : html`<div class="control-button">
                ${this._renderLocateButton()}
                <ha-icon icon="mdi:compass" @click=${this.resetMap} .hidden=${this._locateIconVisible}></ha-icon>
              </div>`}
          ${this._renderAddress()}
        </div>
        <div id="map" ?hidden=${this._mapUnavailable}></div>
      </div>
    `;
  }

  private _renderMapFallback(): TemplateResult {
    return html`
      <div class="map-wrapper">
        ${this.mapPopup
          ? html`<ha-button size="small" @click=${this._toggleDialog}>Open map</ha-button>`
          : html`<span>Mini-map unavailable</span>`}
      </div>
    `;
  }

  private _renderLocateButton(): TemplateResult | typeof nothing {
    if (!this.userLocationEnabled) return nothing;
    const userLocActive = this._userLocationActive;
    return html`
      <ha-icon
        .icon=${userLocActive ? 'mdi:navigation-variant' : 'mdi:navigation-variant-outline'}
        ?active=${userLocActive}
        @click=${() => this._handleUserLocate()}
      >
      </ha-icon>
    `;
  }

  private _renderAddress(): TemplateResult {
    const config = this.mapConfig;
    const hide = config?.hide_map_address ?? false;
    if (hide) return html``;

    const useZoneName = config?.use_zone_name ?? false;

    if (!this._addressReady) {
      return html`<div class="address-line loading"><span class="loader"></span></div>`;
    }

    const address = this._address || {};
    const inZone = !this._deviceNotInZone;
    // const inZone = this._hass.states[config.device_tracker]?.state !== 'not_home';

    const addressContent =
      useZoneName && inZone
        ? html`<span class="primary">${this._deviceState}</span>`
        : html`
            <span class="secondary">${address.streetName}</span>
            <span class="primary">${address.sublocality || address.city}</span>
          `;

    return address?.streetName
      ? html`
          <div class="address-line">
            <ha-icon icon="mdi:map-marker"></ha-icon>
            <div class="address-info">${addressContent}</div>
          </div>
        `
      : html``;
  }

  private _toggleDialog(): void {
    const params = {
      map_config: this.mapConfig,
      use_map_tiler: this.useMapTiler,
    };
    showHaMapDialog(this, params);
  }

  private _computeMapPosition = (): CardMapPosition => {
    let position: CardMapPosition = 'default';
    const mapSec = this.parentNode as HTMLElement | null;
    if (!mapSec) return position;
    const { previousElementSibling, nextElementSibling } = mapSec;
    const hasCardName = this._store.hasCardName;
    if (!previousElementSibling && !nextElementSibling) {
      position = 'single';
    } else if (!previousElementSibling && nextElementSibling && !hasCardName) {
      position = 'top';
    } else if (previousElementSibling && !nextElementSibling) {
      position = 'bottom';
    } else {
      position = 'default';
    }

    const mapStyle = {
      '--vic-map-mask-image': MAP_FILTER[position],
      height: `${this.mapConfig?.map_height || 150}px`,
      'margin-block': MARGIN_BLOCK[position],
    };
    Object.entries(mapStyle).forEach(([key, value]) => {
      this.style.setProperty(key, value);
    });

    // debuglog('final map position:', position, 'margin-block:', MARGIN_BLOCK[position]);

    return position;
  };

  static get styles(): CSSResultGroup {
    return [
      super.styles,
      unsafeCSS(mapstyle),
      unsafeCSS(maplibreStyle),
      css`
        :host {
          display: block;
          width: 100%;
          height: 100%;
          --vsc-marker-size: 24px;
          --vic-map-marker-color: var(--primary-color);
          --vic-marker-filter: none;
          --vic-map-tiles-filter: grayscale(1) contrast(1.1);
          --vic-address-line-color: var(--text-light-primary-color);
        }
        :host([is-dark]) {
          --vic-map-marker-color: var(--accent-color);
          --vic-marker-filter: contrast(1.2) saturate(6) brightness(1.3);
          --vic-map-tiles-filter: brightness(0.8) invert(0.9) contrast(2.1) brightness(2) opacity(27%) grayscale(1);
          /* --vic-map-tiles-filter: brightness(0.7) invert(1) contrast(2.8) brightness(1.8) opacity(0.17) grayscale(1); */
          --vic-address-line-color: var(--primary-text-color);
        }
        *:focus {
          outline: none;
        }
        .leaflet-container {
          background: transparent !important;
        }

        .map-wrapper {
          position: relative;
          width: 100%;
          height: 100%;
          display: flex;
          align-items: center;
          justify-content: center;
        }
        .map-wrapper[safari] {
          width: calc(100% + 0.6rem);
          left: -0.5rem;
        }

        .map-wrapper.loading {
          display: flex;
          align-items: center;
          justify-content: center;
        }

        #overlay-container {
          position: absolute;
          top: 0;
          left: 0;
          width: 100%;
          height: 100%;
        }

        #map {
          height: 100%;
          width: 100%;
          background-color: transparent !important;
          mask-image: var(--vic-map-mask-image);
          mask-composite: intersect;
        }

        #map.interaction-disabled {
          /* Let vertical swipes fall through to the dashboard for scrolling
             instead of being captured by Leaflet's drag handling. */
          touch-action: pan-y;
          cursor: pointer;
        }
        .leaflet-tile-pane,
        .map-tiles {
          filter: var(--vic-map-tiles-filter, none);
          position: relative;
          width: 100%;
          height: 100%;
          /* z-index: 1; */
        }
        .marker {
          position: relative;
          width: var(--vsc-marker-size, 24px) !important;
          height: var(--vsc-marker-size, 24px) !important;
          margin-left: calc(var(--vsc-marker-size, 24px) / -2) !important;
          margin-top: calc(var(--vsc-marker-size, 24px) / -2) !important;
          border: none !important;
          background-color: transparent !important;
          border-radius: 50%;
          /* filter: var(--vic-marker-filter); */
        }

        .marker::before {
          content: '';
          position: absolute;
          width: calc(100% * 1.5);
          height: calc(100% * 1.5);
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%);
          background-image: radial-gradient(
            circle,
            transparent 0%,
            rgb(from var(--vic-map-marker-color) r g b / 25%) 100%
          );
          border-radius: inherit;
        }

        .marker::after {
          content: '';
          position: absolute;
          width: calc(100% * 0.5);
          height: calc(100% * 0.5);
          background-color: var(--vic-map-marker-color);
          border-radius: inherit;
          top: 50%;
          left: 50%;
          transform: translate(-50%, -50%);
          opacity: 1;
          transition: all 0.2s ease;
        }

        .marker:hover::after {
          transform: translate(-50%, -50%) scale(1.2);
        }

        .user-location-marker {
          display: flex;
          justify-content: center;
          align-items: anchor-center;
        }
        .user-location-marker ha-icon {
          color: var(--secondary-text-color);
        }
        .leaflet-control-container {
          display: none;
        }

        .control-button {
          position: absolute;
          top: 1rem;
          right: 1rem;
          display: flex;
          flex-direction: column;
          gap: 0.5rem;
          z-index: 2;
          transition: all 0.3s ease;
        }
        .control-button ha-icon {
          cursor: pointer;
          opacity: 0.5;
          &:hover {
            opacity: 1;
          }
        }
        .control-button ha-icon[active] {
          color: var(--primary-color);
          opacity: 1;
        }

        .address-line {
          position: absolute;
          width: max-content;
          height: fit-content;
          bottom: 1rem;
          left: 1rem;
          z-index: 2;
          display: flex;
          align-items: center;
          gap: 0.5rem;
          color: var(--vic-address-line-color, var(--primary-text-color));
          backdrop-filter: blur(2px);
          text-shadow: 0 0 black;
          ha-icon {
            color: var(--secondary-text-color);
          }
          .address-info {
            display: flex;
            flex-direction: column;
          }
          .address-info span {
            font-weight: 400;
            font-size: 12px;
            letter-spacing: 0.5px;
            line-height: 16px;
          }
          span.primary {
            text-transform: uppercase;
            opacity: 0.8;
            letter-spacing: 1px;
          }
        }
        .loader {
          width: 48px;
          height: 48px;
          display: inline-block;
          position: relative;
        }
        .loader::after,
        .loader::before {
          content: '';
          box-sizing: border-box;
          width: 48px;
          height: 48px;
          border-radius: 50%;
          border: 2px solid var(--vic-address-line-color, var(--primary-text-color));
          position: absolute;
          left: 0;
          top: 0;
          animation: animloader 2s linear infinite;
          opacity: 0;
        }
        .loader::after {
          animation-delay: 1s;
        }

        @keyframes animloader {
          0% {
            transform: scale(0);
            opacity: 0.5;
          }
          100% {
            transform: scale(1);
            opacity: 0;
          }
        }
      `,
    ];
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'vsc-mini-map': MiniMapBox;
  }
}
