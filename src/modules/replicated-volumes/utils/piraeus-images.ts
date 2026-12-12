import { createHash } from 'node:crypto';
import * as yaml from 'js-yaml';

/** The SHA-256 of the v2.12.1 release manifest: a manifest that differs is refused. */
export const PIRAEUS_MANIFEST_SHA256 =
  'b3b9ca9069d32ef8b696e803e3a3988e00c7ae61c65a6f1c02d3a1271051f256';

/**
 * Every image that manifest runs, with the overrides below, by the digest its
 * registry served on 3 December 2026. A tag can be moved to other content; a digest cannot, and
 * the DRBD module these images build goes into the host's kernel.
 */
export const PIRAEUS_IMAGE_DIGESTS: Record<string, string> = {
  'quay.io/piraeusdatastore/drbd-reactor:v1.12.0':
    'sha256:45d03b2643f888f261a670629856a566962bd61c73f79ea7bf638f8cacae8f4e',
  'quay.io/piraeusdatastore/drbd-shutdown-guard:v1.1.3':
    'sha256:f32562ab7826ba86b042b486e5dfb09370e766c417d679aa0e6fc6fb9e34d596',
  'quay.io/piraeusdatastore/drbd9-almalinux10:v9.3.4':
    'sha256:01fed885a6acb339e8a03b04bd45f56b38819cd2052b9fccab9cdf2eb18d73de',
  'quay.io/piraeusdatastore/drbd9-almalinux8:v9.3.4':
    'sha256:7e44f46106dd1e80d19f697a77e1b62fa9e96e11bf65680ed898ef07fb0a48af',
  'quay.io/piraeusdatastore/drbd9-almalinux9:v9.3.4':
    'sha256:c548b204f440e337dddae105c90028ca9845cae5f79d741ea20b637f73224a07',
  'quay.io/piraeusdatastore/drbd9-bookworm:v9.3.4':
    'sha256:3ea8e5016829179f4ac12c04d5107c0efc0934ff37527b8f9bb40050b005781e',
  'quay.io/piraeusdatastore/drbd9-bullseye:v9.3.4':
    'sha256:4aa5011acefce274837910bb476e56de3572115f6d1ed1e728dc4abd5746751d',
  'quay.io/piraeusdatastore/drbd9-jammy:v9.3.4':
    'sha256:d2f4d5daf4585ab5c2e754235971327f02cc568e42ebab804b7945337bccc16e',
  'quay.io/piraeusdatastore/drbd9-noble:v9.3.4':
    'sha256:ec512bb164be38e0b81e3454bc6a951cdce444bdb62f5ab07612097602d4da60',
  'quay.io/piraeusdatastore/drbd9-resolute:v9.3.4':
    'sha256:8cfe5658242063c63025d81bf0ecb760c56ca762b004d6a1779a2456679a62c4',
  'quay.io/piraeusdatastore/drbd9-trixie:v9.3.4':
    'sha256:75e82c3da8725af61958a4f789ff9c6d24837bd4c28b0527f95d7dffd962cbf4',
  'quay.io/piraeusdatastore/ktls-utils:v1.5.0':
    'sha256:7c319d1e3d8a493e6c78e545cff55c5c01a6881a5d4e4aed4a9b407ceceacbd0',
  'quay.io/piraeusdatastore/linstor-affinity-controller:v1.5.0':
    'sha256:27797e5c97d42d7b75af7a45877c6840cdc1be8c6e6d1624dc4a1a46aa79ecbf',
  'quay.io/piraeusdatastore/piraeus-csi-nfs-server:v1.13.3':
    'sha256:22e4055566b525db08fda27b6795570f9350650a0f20d6324fced417da8497ae',
  'quay.io/piraeusdatastore/piraeus-csi:v1.13.3':
    'sha256:768b612296ae289ce20140e3faa87e6bb6d18f31bf7ce3931e87c46d918c0483',
  'quay.io/piraeusdatastore/piraeus-ha-controller:v1.3.4':
    'sha256:ac13aebcbc161792373e181234d9660bbb54ac5425024d5d871992a7eb448b65',
  'quay.io/piraeusdatastore/piraeus-operator:v2.12.1':
    'sha256:1ee785f74e247928f36899e8e41b1af552a0ea3b2df5ec5d2adfa3941247535c',
  'quay.io/piraeusdatastore/piraeus-server:v1.35.3':
    'sha256:3afe7714b5a926cf40174d0336ebb1fb5805279d85fdaa0b5a82276c34560e94',
  'registry.k8s.io/sig-storage/csi-attacher:v4.13.1':
    'sha256:b398d0f5a30202b5261412023b24057bc5a493d8b2b5dad25ebf5c89966e1559',
  'registry.k8s.io/sig-storage/csi-node-driver-registrar:v2.18.1':
    'sha256:f847fb218cdf1d0f0fa79772ca6f46e11d25635eb49c06efb5dccd00b5245ef5',
  'registry.k8s.io/sig-storage/csi-provisioner:v6.4.1':
    'sha256:9e76a2c599ffd7a66f08feeb62ddec61e3545eaa442f8f8f6a495569c0b06829',
  'registry.k8s.io/sig-storage/csi-resizer:v2.3.1':
    'sha256:d5b040c2f6ffb25127169feeb845aaf1fa3279e510d71fbebe386b5becc625cc',
  'registry.k8s.io/sig-storage/csi-snapshotter:v8.7.1':
    'sha256:b534b99edb61a5f95e297da8e2a133d36e27ad098e2f643393986e86f093d425',
  'registry.k8s.io/sig-storage/livenessprobe:v2.20.1':
    'sha256:d06ac4f9242654f278d9c8a4e343b0516542bfc614218d469959c6428765e97f',
};

/**
 * Newer patch releases than the manifest names, for images whose fixes landed
 * after the operator release: CSI sidecars and helpers only, never the DRBD
 * module loaders, whose version goes into the host's kernel.
 */
export const PIRAEUS_TAG_OVERRIDES: Record<string, string> = {
  'quay.io/piraeusdatastore/piraeus-csi': 'v1.13.3',
  'quay.io/piraeusdatastore/piraeus-csi-nfs-server': 'v1.13.3',
  'quay.io/piraeusdatastore/drbd-shutdown-guard': 'v1.1.3',
  'registry.k8s.io/sig-storage/csi-attacher': 'v4.13.1',
  'registry.k8s.io/sig-storage/csi-node-driver-registrar': 'v2.18.1',
  'registry.k8s.io/sig-storage/csi-provisioner': 'v6.4.1',
  'registry.k8s.io/sig-storage/csi-resizer': 'v2.3.1',
  'registry.k8s.io/sig-storage/csi-snapshotter': 'v8.7.1',
  'registry.k8s.io/sig-storage/livenessprobe': 'v2.20.1',
};

interface ImageConfig {
  base: string;
  components: Record<
    string,
    {
      tag: string;
      image: string;
      digest?: string;
      match?: Array<{ image: string; digest?: string }>;
    }
  >;
}

function digestOf(ref: string): string {
  const digest = PIRAEUS_IMAGE_DIGESTS[ref];
  if (!digest) throw new Error(`No pinned digest for ${ref}`);
  return digest;
}

function pinImageConfig(text: string): string {
  const config = yaml.load(text) as ImageConfig;
  for (const component of Object.values(config.components ?? {})) {
    const override = PIRAEUS_TAG_OVERRIDES[`${config.base}/${component.image}`];
    if (override && !component.match?.length) component.tag = override;
    const ref = (image: string) => `${config.base}/${image}:${component.tag}`;
    component.digest = digestOf(ref(component.image));
    for (const match of component.match ?? []) {
      match.digest = digestOf(ref(match.image));
    }
  }
  return yaml.dump(config, { lineWidth: -1 });
}

function pinContainers(
  containers: Array<{ image?: string }> | undefined,
): void {
  for (const c of containers ?? []) {
    if (c.image && !c.image.includes('@')) {
      c.image = `${c.image}@${digestOf(c.image)}`;
    }
  }
}

/**
 * The release manifest with every image fixed by digest, after checking it is
 * the manifest these digests were read for.
 */
export function pinnedPiraeusManifest(
  manifest: string,
  expectedSha256 = PIRAEUS_MANIFEST_SHA256,
): string {
  const sha = createHash('sha256').update(manifest).digest('hex');
  if (sha !== expectedSha256) {
    throw new Error(
      `The volume engine's manifest is not the one Flui checked (SHA-256 ${sha}): refusing to install it`,
    );
  }
  const docs = yaml.loadAll(manifest).filter(Boolean) as Array<
    Record<string, any>
  >;
  for (const doc of docs) {
    if (
      doc.kind === 'ConfigMap' &&
      doc.metadata?.name === 'piraeus-operator-image-config'
    ) {
      for (const key of Object.keys(doc.data ?? {})) {
        doc.data[key] = pinImageConfig(doc.data[key]);
      }
    }
    if (doc.kind === 'Deployment') {
      pinContainers(doc.spec?.template?.spec?.containers);
      pinContainers(doc.spec?.template?.spec?.initContainers);
    }
  }
  return docs.map((d) => yaml.dump(d, { lineWidth: -1 })).join('---\n');
}
