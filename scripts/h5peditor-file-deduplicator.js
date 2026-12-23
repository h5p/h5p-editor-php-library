/* global ns */
/**
 * Lets references to identical files in content parameters point to one file.
 *
 * @namespace H5PEditor.FileDeduplicator
 */
ns.FileDeduplicator = (() => {

  /** @constant {number} TIME_LIMIT_MS Saving must not be held up longer than this. */
  const TIME_LIMIT_MS = 10000;

  /** @constant {RegExp} RELATIVE_PATH File in another content folder, cf. H5PCore::relativePathRegExp */
  const RELATIVE_PATH = /^(?:\.\.\/){1,2}(?:.*content\/)?(?:\d+|editor)\/(.+)$/;

  /** @constant {Map<string, string>} replacements Path => path to use instead, kept for repeated saves. */
  const replacements = new Map();

  /** @constant {Map<string, string>} hashes Path => hash. A path's file never changes, new uploads get new names. */
  const hashes = new Map();

  /**
   * Replace all strings within a value by the visitor's result.
   *
   * @param {*} value Value to process, objects and arrays are changed in place.
   * @param {Function} visitor Receives string and its property name, returns new string.
   * @param {string} [key] Name of the property that holds the value.
   * @returns {*} Processed value.
   */
  const mapStrings = (value, visitor, key) => {
    if (typeof value === 'string') {
      return visitor(value, key);
    }

    if (value !== null && typeof value === 'object') {
      Object.keys(value).forEach((property) => {
        value[property] = mapStrings(value[property], visitor, property);
      });
    }

    return value;
  };

  /**
   * Get group of files that may replace each other: same folder and same extension.
   *
   * @param {string} path Path as used in the parameters.
   * @returns {string|null} Group name, null if path is not a file that belongs to a content.
   */
  const getGroup = (path) => {
    const match = path.match(RELATIVE_PATH);
    const local = (match ? match[1] : path).replace(/#tmp$/, '');
    const parts = local.match(/^([a-z0-9_-]+)\/(?:.*\/)?[^/]+\.([a-z0-9]+)$/i);
    if (!parts || local.includes('./') || local.includes('//')) {
      return null;
    }

    return `${parts[1]}/${parts[2].toLowerCase()}`;
  };

  /**
   * Prefer files stored with the content, then those of other contents, then temporary ones.
   *
   * @param {string} path Path as used in the parameters.
   * @returns {number} Rank, lower is better.
   */
  const getRank = (path) => {
    if (path.endsWith('#tmp')) {
      return 2;
    }

    return path.startsWith('../') ? 1 : 0;
  };

  /**
   * Compare paths for sorting, best file to keep first.
   *
   * @param {string} a First path.
   * @param {string} b Second path.
   * @returns {number} Negative if a goes first, positive if b goes first.
   */
  const comparePaths = (a, b) => {
    return getRank(a) - getRank(b) || (a < b ? -1 : 1);
  };

  /**
   * Request a file. Rejects login or error pages, as those would look like identical files.
   *
   * @param {string} path Path as used in the parameters.
   * @param {string} method HTTP method.
   * @param {AbortSignal} signal Signal to cancel the request.
   * @returns {Promise<Response>} Response for the file.
   */
  const request = async (path, method, signal) => {
    const url = H5P.getPath(path, ns.contentId).replace(/#tmp$/, '');
    const response = await fetch(url, { method, signal });
    const type = response.headers.get('Content-Type') || '';
    if (response.status !== 200 || response.redirected || type.startsWith('text/html')) {
      throw new Error(`Could not load ${path}`);
    }

    return response;
  };

  /**
   * Get size of a file without downloading it.
   *
   * @param {string} path Path as used in the parameters.
   * @param {AbortSignal} signal Signal to cancel the request.
   * @returns {Promise<string>} Size in bytes, 'unknown' if the server does not tell.
   */
  const getSize = async (path, signal) => {
    const response = await request(path, 'HEAD', signal);
    return response.headers.get('Content-Length') || 'unknown';
  };

  /**
   * Get SHA-256 hash of a file.
   *
   * @param {string} path Path as used in the parameters.
   * @param {AbortSignal} signal Signal to cancel the request.
   * @returns {Promise<string>} Hash as comma separated bytes.
   */
  const getHash = async (path, signal) => {
    if (!hashes.has(path)) {
      const response = await request(path, 'GET', signal);
      const data = await response.arrayBuffer();
      if (!data.byteLength) {
        throw new Error(`Empty file ${path}`);
      }
      const digest = await window.crypto.subtle.digest('SHA-256', data);
      hashes.set(path, Array.from(new Uint8Array(digest)).join());
    }

    return hashes.get(path);
  };

  /**
   * Group paths that share the same key, dropping those with a unique or no key.
   *
   * @param {string[]} paths Paths to group.
   * @param {Function} getKey Receives path, returns key or promise of key.
   * @returns {Promise<string[][]>} Groups of at least two paths.
   */
  const groupBy = async (paths, getKey) => {
    const keys = await Promise.all(paths.map(async (path) => {
      try {
        return await getKey(path);
      }
      catch (error) {
        return null; // Leave this file alone
      }
    }));

    const groups = new Map();
    paths.forEach((path, i) => {
      if (keys[i] !== null) {
        groups.set(keys[i], (groups.get(keys[i]) || []).concat(path));
      }
    });

    return Array.from(groups.values()).filter(group => group.length > 1);
  };

  /**
   * Find duplicates and add them to the replacements.
   *
   * @param {string[][]} candidates Groups of paths that may be identical.
   * @returns {Promise<void>} Resolves when all candidates have been compared.
   */
  const findDuplicates = async (candidates) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIME_LIMIT_MS);

    await Promise.all(candidates.map(async (candidate) => {
      const sameSize = await groupBy(candidate, path => getSize(path, controller.signal));
      await Promise.all(sameSize.map(async (paths) => {
        const identical = await groupBy(paths, path => getHash(path, controller.signal));
        identical.forEach((group) => {
          group.sort(comparePaths);
          group.slice(1).forEach(path => replacements.set(path, group[0]));
        });
      }));
    }));

    clearTimeout(timer);
  };

  /**
   * Let references to identical files point to the same file. Never fails.
   *
   * @alias H5PEditor.FileDeduplicator.process
   * @param {string} params Parameters as JSON.
   * @param {Function} done Receives the resulting JSON, synchronously if nothing to compare.
   */
  const process = (params, done) => {
    let parsed;
    try {
      parsed = JSON.parse(params);
    }
    catch (error) {
      done(params);
      return;
    }

    /**
     * Apply replacements and pass on the result.
     */
    const finish = () => {
      let isChanged = false;
      const result = mapStrings(parsed, (value) => {
        // A replacement may have been replaced itself when saving again
        const seen = new Set();
        while (replacements.has(value) && !seen.has(value)) {
          seen.add(value);
          value = replacements.get(value);
          isChanged = true;
        }
        return value;
      });
      done(isChanged ? JSON.stringify(result) : params);
    };

    // Collect files, grouped by what may be identical
    const groups = new Map();
    mapStrings(parsed, (value, key) => {
      const group = (key === 'path' && !replacements.has(value)) ? getGroup(value) : null;
      if (group !== null) {
        groups.set(group, (groups.get(group) || new Set()).add(value));
      }
      return value;
    });
    const candidates = Array.from(groups.values())
      .filter(paths => paths.size > 1)
      .map(paths => Array.from(paths));

    // Browsers offer hashing in secure contexts (HTTPS or localhost) only
    if (!candidates.length || !window.crypto || !window.crypto.subtle) {
      finish();
      return;
    }

    findDuplicates(candidates).catch(() => {
      // Saving is more important than saving space
    }).then(finish);
  };

  return { process };
})();
