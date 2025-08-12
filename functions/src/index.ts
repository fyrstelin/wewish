import * as functions from 'firebase-functions/v1'
import * as admin from 'firebase-admin';

import { spawn } from 'child_process';
import { dirname, basename, join} from 'path';
import * as os from 'os';
import * as fs from 'fs';

import { Cheerio, load } from 'cheerio';
import { URL } from 'url';
import { pushToFactory } from './fcm-pusher'
import { createHash } from 'crypto'
import { nanoid } from 'nanoid'
import { Readable } from 'stream';

const app = admin.initializeApp();

const pushTo = pushToFactory(app);


type Dictionary<T> = {
  [key: string]: T
}

const db = app.database();
const bucket = app.storage().bucket();

const unlink = (p: string) =>
  new Promise<void>((r, q) => fs.unlink(p, err => {
    if (err) {
      q();
    } else {
      r();
    }
  })
  );

export const registerUser = functions.auth.user().onCreate(async ({ uid, displayName }) => {
  if (displayName) {
    await admin.database().ref(`/users/${uid}/name`).set(displayName);
  }

  const admins = await admin.database()
    .ref(`/users`)
    .orderByChild('isAdmin').equalTo(true)
    .once('value')
    .then(x => Object.keys(x.val() || {}));

  await pushTo(admins, {
    type: 'NEW_USER',
    name: displayName || 'John Doe'
  });
});

export type addWish = {
  url: string
  wishlistId: string
  category: string | null
};


const get = (() => {
  type Candidate = (doc: Cheerio<any>) => string | undefined

  const _ = (selector: string, toString?: (x: Cheerio<any>) => string | undefined): Candidate =>
    (e: Cheerio<any>) => {
      const x = e.find(selector);
      const format = toString || ((y: Cheerio<any>) => y.text());
      if (x.length > 0) {
        const res = format(x);
        return res;
      }
      return undefined;
    }

  const any: Candidate = () => undefined;

  const getIt = (field: string, ...candidates: ReadonlyArray<Candidate>) => (e: Cheerio<any>) => {
    for (const candidate of candidates) {
      const x = candidate(e);
      if (x !== undefined) return x;
    }
    throw new functions.https.HttpsError('not-found', `Could not find ${field}.`)
  }

  const meta = (properties: Dictionary<string>) => {
    const selector = `meta${Object.keys(properties).map(key => `[${key}="${properties[key]}"]`).join(' ')}`;
    return _(selector, x => x.attr('content'));
  }

  return {
    name: getIt('name',
      meta({ property: 'og:title' }),
      meta({ property: 'twitter:title' }),
      meta({ name: 'title' }),
      _('title')
    ),
    description: getIt('description',
      meta({ name: 'description' }),
      meta({ name: 'twitter:description' }),
      any
    ),
    category: getIt('category',
      meta({ property: 'product:category' }),
      any
    ),
    imageUrl: getIt('image',
      meta({ property: 'og:image' }),
      meta({ name: 'twitter:image' }),
      meta({ name: 'image' }),
      any
    ),
    url: getIt('url',
      meta({ property: 'og:url' }),
      any
    )
  }
})();

export const addWish = functions
  .region('europe-west1')
  .https.onCall(async ({ url: _url, wishlistId, category }: addWish, ctx) => {
    const url = new URL(_url);
    if (!ctx.auth) {
      throw new functions.https.HttpsError('unauthenticated', 'duuh');
    }
    const hasAccess = await db.ref(`/wishlists/${wishlistId}/members/${ctx.auth.uid}`)
      .once('value')
      .then(x => x.val() === 'owner');

    if (!hasAccess) {
      throw new functions.https.HttpsError('permission-denied', `You do not own ${wishlistId}`);
    }

    const response = await fetch(url.href, {
      headers: {
        'User-Agent': 'wewish.app/3.0'
      },
      signal: AbortSignal.timeout(1000)
    })

    const $ = load(await response.text(), {
      xmlMode: true
    })

    const head = $('head');
    const name = get.name(head);
    const description = get.description(head);
    const cat = category || get.category(head);
    const href = get.url(head) || url.href

    const wishId = nanoid(8);

    await db.ref().update({
      [`/wishlists/${wishlistId}/wishes/${wishId}`]: true,
      [`/wishes/${wishId}`]: {
        wishlistId,
        name,
        description,
        category: cat,
        url: href
      }
    });

    const [imageUrl] = [get.imageUrl(head)]
      .filter(x => !!x)
      .map(x => {
        if (x.startsWith('//')) {
          return url.protocol + x;
        }
        if (!x.startsWith('http')) {
          return url.origin + x;
        }

        return x;
      });

    if (imageUrl) {
      const imgResponse = await fetch(imageUrl)
      const contentType = imgResponse.headers.get('Content-Type') ?? ''
      const file = bucket.file(`uploads/${nanoid()}`)
     
      const stream = file.createWriteStream({
        contentType,
        metadata: {
          metadata: {
            'firebaseStorageDownloadTokens': nanoid(),
            'wish-id': wishId
          }
        }
      })

      await new Promise((r, q) => Readable.fromWeb(imgResponse.body as any)
          .pipe(stream)
          .on('finish', r)
          .on('error', q))
    }
  })

type RedeemInvite = { code: string };
export const redeemInvite = functions
  .region('europe-west1')
  .https.onCall(async (data: RedeemInvite, ctx) => {
    if (ctx.auth) {
      if (!data) {
        throw new functions.https.HttpsError('invalid-argument', 'provide code');
      }
      const wishlistIdRef = await db.ref(`/invites/${data.code}`).once('value');
      if (!wishlistIdRef.exists()) {
        throw new functions.https.HttpsError('not-found', `${data.code} not found`);
      }

      const wishlistId = wishlistIdRef.val();
      await db.ref().update({
        [`/invites/${data.code}`]: null,
        [`/wishlists/${wishlistId}/members/${ctx.auth.uid}`]: 'owner',
        [`/users/${ctx.auth.uid}/wishlists/${wishlistId}`]: true,
      });
    } else {
      throw new functions.https.HttpsError('unauthenticated', 'duh');
    }
  });

type resetWishlist = { listId: string };
export const resetWishlist = functions
  .region('europe-west1')
  .https.onCall(async (data: resetWishlist, ctx) => {
    if (ctx.auth) {
      if (!data || !data.listId) {
        throw new functions.https.HttpsError('invalid-argument', 'provide listId');
      }

      const isOwner = await db.ref(`/wishlists/${data.listId}/members/${ctx.auth.uid}`)
        .once('value')
        .then(x => x.val() === 'owner');
      if (!isOwner) {
        throw new functions.https.HttpsError('permission-denied', 'duh');
      }

      const wishIds = Object.keys((await db.ref(`/wishlists/${data.listId}/wishes`).once('value')).val() || {});
      const updates = wishIds.reduce((acc, id) => ({
        ...acc,
        [id]: null
      }), {});
      await db.ref('bought-wishes').update(updates);
    } else {
      throw new functions.https.HttpsError('unauthenticated', 'duh');
    }
  });

export const handleAccessRequest = functions
  .region('europe-west1')
  .database.ref('/requests/{id}')
  .onCreate(async snapshot => {
    const { wishlistId, requester } = snapshot.val() as { requester: string, wishlistId: string };

    const s = await db.ref(`/wishlists/${wishlistId}/members`)
      .once('value');
    const v = (s.val() || {}) as { [key: string]: string };
    const owners = Object.keys(v)
      .filter(x => v[x] === 'owner');

    const username = (await db.ref(`/users/${requester}/name`)
      .once('value')).val() || '';
    const wishlistTitle = (await db.ref(`/wishlists/${wishlistId}/title`)
      .once('value')).val() || '';


    await pushTo(owners, {
      type: 'ACCESS_REQUEST',
      userId: requester,
      username,
      wishlistId,
      wishlistTitle
    })
  });

export const handleImageUpload = functions
  .region('europe-west1')
  .runWith({ memory: '1GB' })
  .storage.object().onFinalize(async data => {
    const filePath = data.name;

    if (!filePath || dirname(filePath) !== 'uploads') {
      return;
    }

    const fileName = basename(filePath);

    const tmpFilePath = join(os.tmpdir(), fileName);
    const tmpThumbPath = join(os.tmpdir(), `thumb_${fileName}`);
    const file = bucket.file(filePath);

    const { metadata } = await file.getMetadata()
      .then(([x]) => x);

    if (!metadata)
      throw new Error('No metadata found');

    const wishId = metadata['wish-id'];

    if (!wishId) {
      throw new Error('No wishId found');
    }

    const upload = (sourcePath: string, destination: string) => bucket.upload(sourcePath, {
      destination,
      metadata: {
        ...metadata,
        name: destination,
        crc32c: undefined,
        md5Hash: undefined
      }
    }).then(([x]) =>
      `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encodeURIComponent(x.name)}?alt=media&token=${metadata['firebaseStorageDownloadTokens']}`
    );

    try {
      await file.download({
        destination: tmpFilePath
      });

      await Promise.all([
        spawn('convert', [tmpFilePath, '-auto-orient', '-thumbnail', '200x200>', tmpThumbPath]),
        spawn('convert', [tmpFilePath, '-auto-orient', '-resize', '1080x1080>', tmpFilePath])
      ]);

      const [image, thumbnail] = await Promise.all([
        upload(tmpFilePath, `images/${fileName}`),
        upload(tmpThumbPath, `thumbs/${fileName}`)
      ]);

      await file.delete();

      await db.ref(`/wishes/${wishId}`).update({
        image,
        thumbnail
      });
    } finally {
      await Promise.all([
        unlink(tmpFilePath),
        unlink(tmpThumbPath)
      ]).catch();
    }
  })


const dbGet = <T>(path: string, defaultTo?: T): Promise<T> => db.ref(path).once('value')
  .then(s => s ? s.val() : defaultTo)

const htmlTemplate = (() => {
  let templateEtag = ''
  let template = ''
  let validUntil = new Date(0)
  let maxAge = 60

  return async () => {
    const now = new Date()

    if (now > validUntil) {
      const response = await fetch('https://wewish.app/index.html', {
        headers: {
          'If-None-Match': templateEtag
        },
      })

      if (response) {
        const cacheControl: string = response.headers.get('cache-control') ?? ''
        maxAge = parseInt((cacheControl
          .split(',')
          .map(x => x.split('='))
          .find(([key, value]) => key === 'max-age' && value) ?? ['', '60'])[1])

        templateEtag = response.headers.get('etag') ?? ''
        template = await response.text();
      } else {
        maxAge *= 1.2
      }
      maxAge = Math.round(maxAge)
      validUntil = new Date()
      validUntil.setSeconds(validUntil.getSeconds() + maxAge)
    }

    return template
  }
})()

const html = async (meta: { [key: string]: string }) => {
  const template = await htmlTemplate()

  const doc = load(template)

  const head = doc('head')

  for (const [property, value] of Object.entries(meta)) {
    const metaTag = load('<meta>', null, false)
    const tag = metaTag('meta')
    tag.attr('property', property)
    tag.attr('content', value)
    head.append(metaTag.html())
  }
  
  return doc.html()
}

export const host = functions
  .region('europe-west1', 'us-central1')
  .https
  .onRequest(async (req, res) => {
  const match = req.path.match(/^\/wishlists\/(\w+)/)

  const meta = {
    'og:url': `https://wewish.app${req.url}`
  } as Record<string, string>

  if (match) {
    const wishlistId = match[1]
    const [title, description] = await Promise.all([
      dbGet<string>(`/wishlists/${wishlistId}/title`, 'WeWish'),
      dbGet<string>(`/wishlists/${wishlistId}/description`, '')
    ])
    meta['og:title'] = title
    meta['og:description'] = description.split('\n').slice(0, 2).join('\n')
  } else {
    meta['og:title'] = 'WeWish'
    meta['og:description'] = 'Gift Coordinating Made Easy'
  }

  const content = await html(meta)

  res
    .header('etag', createHash('sha1')
      .update(content, 'utf8')
      .digest('hex'))
    .header('last-modified', new Date().toUTCString())
    .header('cache-control', 'max-age=3600')
    .status(200)
    .send(content)
})
