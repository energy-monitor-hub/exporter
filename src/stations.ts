import type { SupabaseClient } from '@supabase/supabase-js';
import type { Config } from './config.js';
import { DiscoveryService } from './discovery/service.js';
import { Exporter } from './exporter/exporter.js';
import type { Outbox } from './exporter/outbox.js';
import type { SuspendLog } from './exporter/suspend.js';
import type { DeviceDescriptor } from './model/types.js';
import type { Logger } from './mqtt/client.js';
import { PackAdapter } from './packs/interpreter.js';
import type { DecoderPack } from './packs/schema.js';
import type { PackUpdater } from './packs/updater.js';
import type { DeviceSetup } from './setup.js';
import type { Source } from './sources/index.js';
import { OutageHistory } from './status.js';

/** One station being read: its connection, decoder and everything kept about it. */
export interface Station {
  readonly id: string;
  readonly setup: DeviceSetup;
  readonly source: Source;
  readonly exporter: Exporter;
  /** `<pack id> v<version>`, or undefined for the built-in code adapter. */
  readonly pack: string | undefined;
  readonly discovery: DiscoveryService;
  readonly outages: OutageHistory | undefined;
  /** Why it cannot run until its credentials change (rejected login). */
  error?: string;
}

export interface StationsDeps {
  config: Config;
  outbox: Outbox;
  packs: Pick<PackUpdater, 'pick' | 'check'>;
  suspends: SuspendLog;
  db: SupabaseClient | undefined;
  signedIn: () => boolean;
  exporterVersion: string;
  log: Logger;
  /** The station's credentials were refused. */
  onRejected?: (station: Station) => void;
}

const packName = (pack: DecoderPack | undefined) => (pack ? `${pack.id} v${pack.version}` : undefined);

/** The stations this exporter reads. Each runs on its own: one failing never stops another. */
export class Stations {
  private readonly stations = new Map<string, Station>();
  /** Descriptor per serial number seen, so queued rows of a removed station can still be written. */
  private readonly descriptors = new Map<string, DeviceDescriptor>();

  constructor(private readonly d: StationsDeps) {}

  list(): Station[] {
    return [...this.stations.values()];
  }

  /** Without an id, the first station. */
  get(id?: string): Station | undefined {
    return id === undefined ? this.list()[0] : this.stations.get(id);
  }

  descriptor(sn: string): DeviceDescriptor | undefined {
    return this.descriptors.get(sn);
  }

  /** Starts a station, or restarts it with other credentials or another decoder. */
  async start(id: string, setup: DeviceSetup): Promise<void> {
    const { plugin, credentials } = setup;
    const { config, log, outbox, suspends, db } = this.d;
    const before = this.stations.get(id);
    const pack = this.d.packs.pick(plugin.vendor, plugin.productCode(credentials));
    if (pack) log.info(`exporter: decoding with pack ${packName(pack)}`);
    const source = plugin.open(credentials, { config, logger: log, state: outbox, adapter: pack ? new PackAdapter(pack) : undefined });
    const exporter = new Exporter(source.adapter, outbox, { sn: source.sn, suspends });
    const discovery =
      before?.discovery ??
      new DiscoveryService({ db, signedIn: this.d.signedIn, source: () => this.stations.get(id)?.source, exporterVersion: this.d.exporterVersion, log });
    const outages = before?.outages ?? (db ? new OutageHistory(db, () => this.stations.get(id)?.source.sn) : undefined);
    const station: Station = { id, setup, source, exporter, pack: packName(pack), discovery, outages };

    this.descriptors.set(source.sn, source.adapter.descriptor);
    source.onPayload((payload, at, topic) => {
      discovery.observe(payload); // has its own error handling
      try {
        exporter.onMessage(payload, at);
        this.descriptors.set(source.sn, source.adapter.descriptor);
      } catch (err) {
        log.error(`exporter: failed to handle ${topic}: ${(err as Error).message}`);
      }
    });
    this.stations.set(id, station);
    outages?.invalidate();
    source.start().catch((err: unknown) => {
      if (this.stations.get(id) !== station) return;
      station.error = plugin.describeFatal?.(err) ?? (err as Error).message;
      log.error(`exporter: ${station.error}`);
      this.d.onRejected?.(station);
    });
    // Only now: a connection both of them use stays open.
    if (before) await this.close(before);
  }

  async stop(id: string): Promise<void> {
    const station = this.stations.get(id);
    this.stations.delete(id);
    if (station) await this.close(station);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.stations.keys()].map((id) => this.stop(id)));
  }

  sample(now: Date): void {
    for (const { exporter } of this.stations.values()) {
      try {
        exporter.sample(now);
      } catch (err) {
        this.d.log.error(`exporter: sample failed: ${(err as Error).message}`);
      }
    }
  }

  /** Looks for newer decoder packs and restarts the stations that get one. */
  async checkPacks(): Promise<void> {
    const { packs, log } = this.d;
    if (this.stations.size === 0) return;
    await packs.check(this.list().map(({ setup, source }) => ({ vendor: setup.plugin.vendor, productCode: source.productCode })));
    for (const s of this.list()) {
      const next = packName(packs.pick(s.setup.plugin.vendor, s.source.productCode));
      if (next === s.pack || s.error || this.stations.get(s.id) !== s) continue;
      log.info(`packs: switching the decoder to ${next ?? 'the built-in one'}`);
      await this.start(s.id, s.setup);
    }
  }

  invalidateOutages(): void {
    for (const s of this.stations.values()) s.outages?.invalidate();
  }

  private async close(station: Station): Promise<void> {
    await station.source.stop().catch((err: unknown) => this.d.log.warn(`exporter: stopping the source failed: ${(err as Error).message}`));
  }
}
