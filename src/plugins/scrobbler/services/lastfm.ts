import crypto from 'node:crypto';

import { BrowserWindow, dialog, net } from 'electron';

import { t } from '@/i18n';

import { ScrobblerBase } from './base';

import type { LastFmScrobblerName, ScrobblerPluginConfig } from '../index';
import type { SetConfType } from '../main';
import type { SongInfo } from '@/providers/song-info';

interface LastFmData {
  method: string;
  timestamp?: number;
}

interface LastFmSongData {
  track?: string;
  duration?: number;
  artist?: string;
  album?: string;
  api_key: string;
  sk?: string;
  format: string;
  method: string;
  timestamp?: number;
  api_sig?: string;
}

type LastFmScrobblerConfig =
  ScrobblerPluginConfig['scrobblers'][LastFmScrobblerName];

export class LastFmScrobbler extends ScrobblerBase {
  mainWindow: BrowserWindow;
  private readonly scrobbler: LastFmScrobblerName;
  private authPromise: Promise<boolean> | undefined;

  constructor(mainWindow: BrowserWindow, scrobbler: LastFmScrobblerName) {
    super();

    this.mainWindow = mainWindow;
    this.scrobbler = scrobbler;
  }

  override isSessionCreated(config: ScrobblerPluginConfig): boolean {
    return !!config.scrobblers[this.scrobbler].sessionKey;
  }

  override async createSession(
    config: ScrobblerPluginConfig,
    setConfig: SetConfType,
  ): Promise<ScrobblerPluginConfig> {
    // Get and store the session key
    const scrobbler = config.scrobblers[this.scrobbler];
    if (scrobbler.sessionKey) {
      setConfig(config);
      return config;
    }
    const json = await getSession(scrobbler);
    if (json.error) {
      scrobbler.token = await createToken(scrobbler);
      // If is successful, we need retry the request
      this.authenticate(scrobbler).then((it) => {
        if (it) {
          this.createSession(config, setConfig);
        } else {
          // failed
          setConfig(config);
        }
      });
    }
    if (json.session) {
      scrobbler.sessionKey = json.session.key;
    }
    setConfig(config);
    return config;
  }

  override setNowPlaying(
    songInfo: SongInfo,
    config: ScrobblerPluginConfig,
    setConfig: SetConfType,
  ): void {
    if (!config.scrobblers[this.scrobbler].sessionKey) {
      return;
    }

    // This sets the now playing status in last.fm
    const data = {
      method: 'track.updateNowPlaying',
    };
    this.postSongDataToAPI(songInfo, config, data, setConfig);
  }

  override addScrobble(
    songInfo: SongInfo,
    config: ScrobblerPluginConfig,
    setConfig: SetConfType,
  ): void {
    if (!config.scrobblers[this.scrobbler].sessionKey) {
      return;
    }

    // This adds one scrobbled song to last.fm
    const data = {
      method: 'track.scrobble',
      timestamp: Math.trunc(
        (Date.now() - (songInfo.elapsedSeconds ?? 0)) / 1000,
      ),
    };
    this.postSongDataToAPI(songInfo, config, data, setConfig);
  }

  private async postSongDataToAPI(
    songInfo: SongInfo,
    config: ScrobblerPluginConfig,
    data: LastFmData,
    setConfig: SetConfType,
  ): Promise<void> {
    const scrobbler = config.scrobblers[this.scrobbler];
    // This sends a post request to the api, and adds the common data
    if (!scrobbler.sessionKey) {
      await this.createSession(config, setConfig);
    }

    const title =
      config.alternativeTitles && songInfo.alternativeTitle !== undefined
        ? songInfo.alternativeTitle
        : songInfo.title;

    const artist =
      config.alternativeArtist && songInfo.tags?.at(0) !== undefined
        ? songInfo.tags?.at(0)
        : songInfo.artist;

    const postData: LastFmSongData = {
      track: title,
      duration: songInfo.songDuration,
      artist: artist,
      ...(songInfo.album ? { album: songInfo.album } : undefined), // Will be undefined if current song is a video
      api_key: scrobbler.apiKey,
      sk: scrobbler.sessionKey,
      format: 'json',
      ...data,
    };

    postData.api_sig = createApiSig(postData, scrobbler.secret);
    const formData = createFormData(postData);
    net
      .fetch(scrobbler.apiRoot, {
        method: 'POST',
        body: formData,
      })
      .catch(
        async (error: {
          response?: {
            data?: {
              error: number;
            };
          };
        }) => {
          if (error?.response?.data?.error === 9) {
            // Session key is invalid, so remove it from the config and reauthenticate
            scrobbler.sessionKey = undefined;
            scrobbler.token = await createToken(scrobbler);
            this.authenticate(scrobbler).then((it) => {
              if (it) {
                this.createSession(config, setConfig);
              } else {
                // failed
                setConfig(config);
              }
            });
          } else {
            console.error(error);
          }
        },
      );
  }

  private authenticate(config: LastFmScrobblerConfig): Promise<boolean> {
    if (!this.authPromise) {
      this.authPromise = new Promise<boolean>((resolve) => {
        let authSucceeded = false;
        const url = `${config.authUrl}?api_key=${config.apiKey}&token=${config.token}`;
        const browserWindow = new BrowserWindow({
          width: 500,
          height: 600,
          show: false,
          webPreferences: {
            nodeIntegration: false,
          },
          autoHideMenuBar: true,
          parent: this.mainWindow,
          minimizable: false,
          maximizable: false,
          paintWhenInitiallyHidden: true,
          modal: true,
          center: true,
        });
        browserWindow.loadURL(url).then(() => {
          browserWindow.show();
          if (this.scrobbler === 'sonosphere') {
            const interval = setInterval(async () => {
              try {
                const session = (await getSession(config)).session;
                if (session) {
                  config.sessionKey = session.key;
                  clearInterval(interval);
                  authSucceeded = true;
                  resolve(true);
                  browserWindow.close();
                }
              } catch {
                // Wait for the next attempt
              }
            }, 2000);
            browserWindow.on('closed', () => clearInterval(interval));
          } else {
            const authHostname = new URL(config.authUrl).hostname;
            browserWindow.webContents.on('did-navigate', async (_, newUrl) => {
              const url = URL.parse(newUrl);
              if (url?.hostname.endsWith(authHostname)) {
                if (url.pathname === '/api/auth') {
                  const isApproveScreen =
                    (await browserWindow.webContents.executeJavaScript(
                      "!!document.getElementsByName('confirm').length",
                    )) as boolean;
                  // successful authentication
                  if (!isApproveScreen) {
                    authSucceeded = true;
                    resolve(true);
                    browserWindow.close();
                  }
                } else if (url.pathname === '/api/None') {
                  resolve(false);
                  browserWindow.close();
                }
              }
            });
          }
          browserWindow.on('closed', () => {
            if (!authSucceeded) {
              dialog.showMessageBox({
                title: t(
                  `plugins.scrobbler.dialog.${this.scrobbler}.auth-failed.title`,
                ),
                message: t(
                  `plugins.scrobbler.dialog.${this.scrobbler}.auth-failed.message`,
                ),
                type: 'error',
              });
              resolve(false);
            }
            this.authPromise = undefined;
          });
        });
      });
    }
    return this.authPromise;
  }
}

const createFormData = (parameters: LastFmSongData) => {
  // Creates the body for in the post request
  const formData = new URLSearchParams();
  for (const key in parameters) {
    formData.append(key, String(parameters[key as keyof LastFmSongData]));
  }

  return formData;
};

const createQueryString = (
  parameters: Record<string, unknown>,
  apiSignature: string,
) => {
  // Creates a querystring
  const queryData = [];
  parameters.api_sig = apiSignature;
  for (const key in parameters) {
    queryData.push(
      `${encodeURIComponent(key)}=${encodeURIComponent(
        String(parameters[key]),
      )}`,
    );
  }

  return '?' + queryData.join('&');
};

const createApiSig = (parameters: LastFmSongData, secret: string) => {
  // This function creates the api signature, see: https://www.last.fm/api/authspec
  let sig = '';

  Object.entries(parameters)
    .sort(([a], [b]) => a.localeCompare(b))
    .forEach(([key, value]) => {
      if (key === 'format') {
        return;
      }
      sig += key + value;
    });

  sig += secret;
  sig = crypto.createHash('md5').update(sig, 'utf-8').digest('hex');
  return sig;
};

const getSession = async (config: LastFmScrobblerConfig) => {
  const data = {
    api_key: config.apiKey,
    format: 'json',
    method: 'auth.getsession',
    token: config.token,
  };
  const apiSignature = createApiSig(data, config.secret);
  const response = await net.fetch(
    `${config.apiRoot}${createQueryString(data, apiSignature)}`,
  );
  return (await response.json()) as {
    error?: string;
    session?: {
      key: string;
    };
  };
};

const createToken = async ({
  apiKey,
  apiRoot,
  secret,
}: LastFmScrobblerConfig) => {
  // Creates and stores the auth token
  const data: {
    method: string;
    api_key: string;
    format: string;
  } = {
    method: 'auth.gettoken',
    api_key: apiKey,
    format: 'json',
  };
  const apiSigature = createApiSig(data, secret);
  const response = await net.fetch(
    `${apiRoot}${createQueryString(data, apiSigature)}`,
  );
  const json = (await response.json()) as Record<string, string>;
  return json?.token;
};
