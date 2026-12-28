// ==UserScript==
// @name        Twitchコメントオーバーレイ
// @namespace   masamasa1029.twitch-comment-overlay
// @description Twitch のコメントを、動画の左端または右端に縦リストで重ねて表示します（コメントは匿名IRCから取得、7TV/BTTV/FFZエモート対応、アーカイブ対応）。
// @match       https://www.twitch.tv/*
// @version     0.1.5
// @updateURL   https://raw.githubusercontent.com/masamasa1029/TwitchCommentOverlay/main/TwitchCommentOverlay.user.js
// @downloadURL https://raw.githubusercontent.com/masamasa1029/TwitchCommentOverlay/main/TwitchCommentOverlay.user.js
// @grant       GM_registerMenuCommand
// @grant       GM_getValue
// @grant       GM_setValue
// @grant       GM_xmlhttpRequest
// @connect     7tv.io
// @connect     api.betterttv.net
// @connect     api.frankerfacez.com
// @run-at      document-idle
// @noframes
// ==/UserScript==

(function () {
  "use strict";

  /*
   * 用語ガイド:
   *   IRC        : Twitch のチャットが使っている通信方式。匿名のまま
   *                WebSocket で接続してコメントを受け取れる。
   *   タグ       : IRC の各行に付く付加情報（投稿者名・色・エモート位置など）。
   *   エモート   : Twitch のスタンプ画像。公式エモートはタグの位置情報で、
   *                7TV / BetterTTV / FrankerFaceZ のエモートは名前で判別する。
   *   パネル     : 動画の上に重ねるコメント一覧の枠。マウス操作は素通しする。
   *   連投規制   : 同じ人の同じ文の繰り返しや、短時間の大量投稿を
   *                表示から外す仕組み。
   *   アーカイブ : 過去配信の動画ページ（twitch.tv/videos/<数字>）。
   *                チャットリプレイを再生位置に合わせて表示する。
   *
   * コメント取得は TwitchCommentScrollApi（ニコニコ風スクロール版）と
   * 同じ経路で、表示と設定は TwitchCommentViewer に合わせている。
   */

  const SCRIPT_NAME = "TwitchCommentOverlay";
  const SETTINGS_KEY = `${SCRIPT_NAME}.settings.v1`;
  const STYLE_ID = `${SCRIPT_NAME}Style`;
  const PLAYER_SELECTOR = ".video-player__container";

  /** 保持するコメント行の上限。超えた分は古い方から外す。 */
  const MAX_COMMENT_ROWS = 300;
  /** 取り込み済みメッセージ ID の保持上限。 */
  const SEEN_MESSAGE_ID_LIMIT = 2000;

  const DEFAULT_SETTINGS = Object.freeze({
    show: true,
    // パネルの配置と大きさ。
    side: "right", // "left" か "right"
    panelWidth: 380, // px
    panelHeightPercent: 100, // 動画の高さに対する割合（%）
    panelMargin: 12, // 動画の端から開ける余白（px）
    // TwitchCommentViewer と同じ表示設定。
    hideSenderName: true,
    hideEmote: false,
    spamFilterEnabled: false,
    showModerationMessages: false,
    hideBotComments: true,
    extraBotNames: "",
    deletedCommentMode: "strikethrough", // "hide" / "show" / "strikethrough"
    textColor: "#ffffff",
    backgroundColor: "#000000",
    linkColor: "#aaaaaa",
    // 背景は動画が透けて見えるよう、初期値は半透明にする。
    backgroundOpacity: 30, // 0〜100
    textOpacity: 100, // 0〜100
    fontWeight: "normal", // "normal" か "bold"
    fontSize: 18,
    commentGap: 12,
    smoothScroll: true,
  });

  let config = loadSettings();

  // プレイヤーとパネルの状態。
  let screen = null;
  let video = null;
  let panel = null;
  let commentList = null;
  let commentInner = null;
  let mountedUrl = "";
  let pageObserver = null;
  let watchdogTimer = null;
  let discoveryQueued = false;
  let controlsFrame = null;
  let menuFrame = null;
  let smoothScrollFrameId = null;
  let smoothScrollLastTimestamp = null;

  const spamFilter = createSpamFilter();

  /** チャンネル名として認めない予約パス（チャンネル名ではないもの）。 */
  const RESERVED_PATHS = new Set([
    "directory",
    "videos",
    "video",
    "settings",
    "subscriptions",
    "inventory",
    "drops",
    "wallet",
    "friends",
    "search",
    "following",
    "esports",
    "music",
    "gaming",
    "irl",
    "prime",
    "turbo",
    "login",
    "signup",
    "clips",
    "creator",
    "dashboard",
    "embed",
    "moderator",
    "popout",
  ]);

  /** IRC 接続とエモート表、アーカイブ取得の状態。 */
  const apiState = {
    channel: null, // 現在接続しているチャンネル名（小文字）
    socket: null,
    reconnectTimerId: null,
    reconnectDelayMs: 1000,
    generation: 0, // チャンネル切り替えのたびに増やし、古い接続を捨てる
    seenMessageIds: new Set(),
    thirdPartyEmotes: new Map(), // エモート名 → 画像URL
    emoteTableRoomId: null, // エモート表を取得済みの room-id
    archive: null, // アーカイブ再生中の状態（startArchive を参照）
    archiveVideoId: null, // 取得を試みたアーカイブ動画ID
  };

  // ---------------------------------------------------------------------------
  // 設定の読み書き
  // ---------------------------------------------------------------------------

  /**
   * 保存済み設定を読み込む。無ければ既定値。
   *
   * @returns {object} 設定
   */
  function loadSettings() {
    let stored = {};
    try {
      stored = GM_getValue(SETTINGS_KEY, {});
    } catch (error) {
      console.warn(`${SCRIPT_NAME}: 設定を読み込めませんでした`, error);
    }
    return normalizeSettings(stored);
  }

  /**
   * 設定を保存する。
   */
  function saveSettings() {
    try {
      GM_setValue(SETTINGS_KEY, config);
    } catch (error) {
      console.warn(`${SCRIPT_NAME}: 設定を保存できませんでした`, error);
    }
  }

  /**
   * 設定値を、型と範囲が正しい形へそろえる。
   * 保存値やフォーム入力が壊れていても、既定値へ倒して動かす。
   *
   * @param {object} value 元の設定値
   * @returns {object} そろえた設定
   */
  function normalizeSettings(value) {
    const raw = value && typeof value === "object" ? value : {};
    return {
      show: booleanSetting(raw.show, DEFAULT_SETTINGS.show),
      side: optionSetting(raw.side, DEFAULT_SETTINGS.side, ["left", "right"]),
      panelWidth: numberSetting(
        raw.panelWidth,
        DEFAULT_SETTINGS.panelWidth,
        160,
        1600,
        true,
      ),
      panelHeightPercent: numberSetting(
        raw.panelHeightPercent,
        DEFAULT_SETTINGS.panelHeightPercent,
        20,
        100,
        true,
      ),
      panelMargin: numberSetting(
        raw.panelMargin,
        DEFAULT_SETTINGS.panelMargin,
        0,
        200,
        true,
      ),
      hideSenderName: booleanSetting(
        raw.hideSenderName,
        DEFAULT_SETTINGS.hideSenderName,
      ),
      hideEmote: booleanSetting(raw.hideEmote, DEFAULT_SETTINGS.hideEmote),
      spamFilterEnabled: booleanSetting(
        raw.spamFilterEnabled,
        DEFAULT_SETTINGS.spamFilterEnabled,
      ),
      showModerationMessages: booleanSetting(
        raw.showModerationMessages,
        DEFAULT_SETTINGS.showModerationMessages,
      ),
      hideBotComments: booleanSetting(
        raw.hideBotComments,
        DEFAULT_SETTINGS.hideBotComments,
      ),
      extraBotNames: stringSetting(
        raw.extraBotNames,
        DEFAULT_SETTINGS.extraBotNames,
        500,
      ),
      deletedCommentMode: optionSetting(
        raw.deletedCommentMode,
        DEFAULT_SETTINGS.deletedCommentMode,
        ["hide", "show", "strikethrough"],
      ),
      textColor: colorSetting(raw.textColor, DEFAULT_SETTINGS.textColor),
      backgroundColor: colorSetting(
        raw.backgroundColor,
        DEFAULT_SETTINGS.backgroundColor,
      ),
      linkColor: colorSetting(raw.linkColor, DEFAULT_SETTINGS.linkColor),
      backgroundOpacity: numberSetting(
        raw.backgroundOpacity,
        DEFAULT_SETTINGS.backgroundOpacity,
        0,
        100,
        true,
      ),
      textOpacity: numberSetting(
        raw.textOpacity,
        DEFAULT_SETTINGS.textOpacity,
        0,
        100,
        true,
      ),
      fontWeight: optionSetting(
        raw.fontWeight,
        DEFAULT_SETTINGS.fontWeight,
        ["normal", "bold"],
      ),
      fontSize: numberSetting(
        raw.fontSize,
        DEFAULT_SETTINGS.fontSize,
        10,
        48,
        true,
      ),
      commentGap: numberSetting(
        raw.commentGap,
        DEFAULT_SETTINGS.commentGap,
        0,
        60,
        true,
      ),
      smoothScroll: booleanSetting(
        raw.smoothScroll,
        DEFAULT_SETTINGS.smoothScroll,
      ),
    };
  }

  /**
   * 数値設定を範囲内へ収める。
   *
   * @param {*} value 元の値
   * @param {number} fallback 使えないときの既定値
   * @param {number} min 最小値
   * @param {number} max 最大値
   * @param {boolean} integer 整数へ丸めるか
   * @returns {number} そろえた数値
   */
  function numberSetting(value, fallback, min, max, integer = false) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    const clamped = Math.min(max, Math.max(min, number));
    return integer ? Math.round(clamped) : clamped;
  }

  /**
   * 真偽値設定をそろえる。
   *
   * @param {*} value 元の値
   * @param {boolean} fallback 使えないときの既定値
   * @returns {boolean} そろえた真偽値
   */
  function booleanSetting(value, fallback) {
    if (typeof value === "boolean") return value;
    if (value === "true" || value === "1" || value === 1) return true;
    if (value === "false" || value === "0" || value === 0) return false;
    return fallback;
  }

  /**
   * 選択肢設定をそろえる。
   *
   * @param {*} value 元の値
   * @param {string} fallback 使えないときの既定値
   * @param {string[]} options 認める選択肢
   * @returns {string} そろえた選択肢
   */
  function optionSetting(value, fallback, options) {
    return options.includes(value) ? value : fallback;
  }

  /**
   * 文字列設定をそろえる。
   *
   * @param {*} value 元の値
   * @param {string} fallback 使えないときの既定値
   * @param {number} maxLength 最大の長さ
   * @returns {string} そろえた文字列
   */
  function stringSetting(value, fallback, maxLength) {
    return typeof value === "string" ? value.slice(0, maxLength) : fallback;
  }

  /**
   * 色設定を #rrggbb 形式へそろえる（色入力欄がこの形式のため）。
   *
   * @param {*} value 元の値
   * @param {string} fallback 使えないときの既定値
   * @returns {string} #rrggbb 形式の色
   */
  function colorSetting(value, fallback) {
    return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value)
      ? value.toLowerCase()
      : fallback;
  }

  /**
   * #rrggbb 形式の色に不透明度を付けて、CSS の rgba() 文字列にする。
   *
   * @param {string} hexColor #rrggbb 形式の色
   * @param {number} opacityPercent 不透明度（0〜100。100で不透明）
   * @returns {string} rgba() 文字列
   */
  function hexColorToRgba(hexColor, opacityPercent) {
    const colorMatch = String(hexColor).match(/^#([0-9a-fA-F]{6})$/);
    if (!colorMatch) return hexColor;
    const red = parseInt(colorMatch[1].slice(0, 2), 16);
    const green = parseInt(colorMatch[1].slice(2, 4), 16);
    const blue = parseInt(colorMatch[1].slice(4, 6), 16);
    const clampedPercent = Math.min(
      100,
      Math.max(0, Number.isFinite(opacityPercent) ? opacityPercent : 100),
    );
    return `rgba(${red}, ${green}, ${blue}, ${Math.round(clampedPercent) / 100})`;
  }

  // ---------------------------------------------------------------------------
  // IRC の解析とコメント部品への分解
  // ---------------------------------------------------------------------------

  /**
   * 現在の URL からチャンネル名を取り出す。
   * twitch.tv/<channel> 形式で、予約パスでなければチャンネルとみなす。
   *
   * @returns {string|null} チャンネル名（小文字）。配信ページでなければ null
   */
  function channelFromLocation() {
    const pathParts = location.pathname
      .split("/")
      .filter((part) => part !== "");
    if (pathParts.length !== 1) return null;
    let channel;
    try {
      channel = decodeURIComponent(pathParts[0]).toLowerCase();
    } catch {
      return null;
    }
    if (!/^[a-z0-9_]+$/.test(channel)) return null;
    if (RESERVED_PATHS.has(channel)) return null;
    return channel;
  }

  /**
   * 現在の URL からアーカイブ動画IDを取り出す。
   * twitch.tv/videos/<数字> 形式。
   *
   * @returns {string|null} 動画ID。アーカイブページでなければ null
   */
  function archiveVideoIdFromLocation() {
    const pathParts = location.pathname
      .split("/")
      .filter((part) => part !== "");
    if (pathParts.length !== 2 || pathParts[0] !== "videos") return null;
    if (!/^\d+$/.test(pathParts[1])) return null;
    return pathParts[1];
  }

  /**
   * IRC のタグ文字列をオブジェクトへ分解する。
   * 値の中の \s（空白）・\:（セミコロン）・\\（バックスラッシュ）等の
   * エスケープも戻す。
   *
   * @param {string} tagText "key=value;key=value" 形式（先頭の @ は除く）
   * @returns {object} タグの辞書
   */
  function parseIrcTags(tagText) {
    const tags = {};
    for (const pair of String(tagText || "").split(";")) {
      if (pair === "") continue;
      const equalIndex = pair.indexOf("=");
      if (equalIndex < 0) {
        tags[pair] = "";
      } else {
        tags[pair.slice(0, equalIndex)] = pair
          .slice(equalIndex + 1)
          .replace(/\\s/g, " ")
          .replace(/\\:/g, ";")
          .replace(/\\r/g, "\r")
          .replace(/\\n/g, "\n")
          .replace(/\\\\/g, "\\");
      }
    }
    return tags;
  }

  /**
   * IRC の1行を、タグ・送信元・コマンド・末尾テキストへ分解する。
   *
   * @param {string} line IRC の行
   * @returns {{tags: object, prefix: string, command: string,
   *   trailing: string|null}|null} 読めなければ null
   */
  function parseIrcLine(line) {
    if (typeof line !== "string" || line === "") return null;
    const match = line.match(/^(?:@(\S+) )?(?::(\S+) )?(\S+)(?: (.*))?$/);
    if (!match) return null;
    const [, tagText, prefix, command, restText] = match;
    let trailing = null;
    if (restText !== undefined) {
      const trailingIndex = restText.indexOf(" :");
      if (trailingIndex >= 0) {
        trailing = restText.slice(trailingIndex + 2);
      } else if (restText.startsWith(":")) {
        trailing = restText.slice(1);
      }
    }
    return {
      tags: tagText ? parseIrcTags(tagText) : {},
      prefix: prefix || "",
      command,
      trailing,
    };
  }

  /**
   * IRC の1行を、表示側で使うイベントへ変換する。
   *
   * 対応するもの:
   *   PRIVMSG   : コメント
   *   CLEARMSG  : コメント1件の削除（NGワード等で消されたもの）
   *   CLEARCHAT : BAN・タイムアウト（対象なしならチャット全体のクリア）
   *   ROOMSTATE : チャットルーム情報（チャンネルの数値IDが分かる）
   *   PING      : 接続維持の確認（PONG を返す必要がある）
   *
   * @param {string} line IRC の行
   * @returns {object|null} イベント。対応しない行は null
   */
  function ircLineToEvent(line) {
    const parsedLine = parseIrcLine(line);
    if (!parsedLine) return null;
    const { tags, prefix, command, trailing } = parsedLine;

    if (command === "PING") return { kind: "ping" };

    if (command === "PRIVMSG" && trailing !== null) {
      const loginMatch = prefix.match(/^([^!]+)!/);
      const senderLogin = loginMatch ? loginMatch[1].toLowerCase() : "";
      // /me のアクションは \x01ACTION 本文\x01 の形で届く。
      const actionMatch = trailing.match(/^\u0001ACTION (.*)\u0001$/s);
      const badgeTypes = String(tags.badges || "")
        .split(",")
        .map((badge) => badge.split("/")[0])
        .filter((badgeType) => badgeType !== "");
      return {
        kind: "comment",
        message: {
          id: tags.id || null,
          content: actionMatch ? actionMatch[1] : trailing,
          emotesTag: tags.emotes || "",
          isAction: Boolean(actionMatch),
          sender: {
            username: tags["display-name"] || senderLogin,
            login: senderLogin,
            color: tags.color || null,
            badgeTypes,
          },
        },
      };
    }

    if (command === "CLEARMSG") {
      return {
        kind: "deleted",
        messageId: tags["target-msg-id"] || null,
        targetLogin: (tags.login || "").toLowerCase() || null,
      };
    }

    if (command === "CLEARCHAT") {
      const banDurationSeconds = Number(tags["ban-duration"]);
      return {
        kind: "clearchat",
        // 対象がいれば BAN・タイムアウト、いなければ全体クリア。
        targetLogin: trailing ? trailing.toLowerCase() : null,
        banDurationSeconds:
          Number.isFinite(banDurationSeconds) && banDurationSeconds > 0
            ? banDurationSeconds
            : null,
      };
    }

    if (command === "ROOMSTATE") {
      return { kind: "roomstate", roomId: tags["room-id"] || null };
    }

    return null;
  }

  /**
   * テキストを、通常テキストと URL の部品に分解する。
   * URL 末尾の句読点や閉じ括弧は、文の一部とみなして URL から外す。
   *
   * @param {string} text 対象テキスト
   * @returns {Array<{kind: string, text: string}>} 部品の並び
   */
  function splitTextWithUrls(text) {
    const parts = [];
    const urlPattern = /https?:\/\/[^\s<>"'。、）」』】)\]}]+/g;
    let lastIndex = 0;
    let match;
    while ((match = urlPattern.exec(text)) !== null) {
      let urlText = match[0];
      const trailingPunctuation = urlText.match(/[.,;:!?。、）」』】]+$/);
      if (trailingPunctuation) {
        urlText = urlText.slice(0, -trailingPunctuation[0].length);
      }
      if (match.index > lastIndex) {
        parts.push({ kind: "text", text: text.slice(lastIndex, match.index) });
      }
      parts.push({ kind: "url", text: urlText });
      lastIndex = match.index + urlText.length;
      urlPattern.lastIndex = lastIndex;
    }
    if (lastIndex < text.length) {
      parts.push({ kind: "text", text: text.slice(lastIndex) });
    }
    return parts;
  }

  /**
   * コメント本文を、通常テキストとエモート画像の部品に分解する。
   *
   * 公式エモートは IRC タグの位置情報（エモートID:開始-終了）で切り分け、
   * 残りのテキストは空白区切りの単語ごとに外部エモート表と照合する。
   * 位置は Unicode コードポイント単位なので、本文もコードポイント配列で扱う。
   *
   * @param {string} content コメント本文
   * @param {string} emotesTag IRC タグの emotes 値
   * @returns {Array<{kind: string, text?: string, name?: string, url?: string}>}
   *   部品の並び
   */
  function buildCommentParts(content, emotesTag) {
    const parts = [];

    /**
     * テキスト部品を足す。直前もテキストならつなげる。
     *
     * @param {string} text 足すテキスト
     */
    function pushTextPart(text) {
      if (text === "") return;
      const previousPart = parts[parts.length - 1];
      if (previousPart && previousPart.kind === "text") {
        previousPart.text += text;
      } else {
        parts.push({ kind: "text", text });
      }
    }

    /**
     * テキスト断片を、外部エモートで分割しながら足す。
     *
     * @param {string} text テキスト断片
     */
    function pushTextWithThirdPartyEmotes(text) {
      if (apiState.thirdPartyEmotes.size === 0) {
        pushTextPart(text);
        return;
      }
      // 空白を保持したまま単語へ分ける。
      for (const token of text.split(/(\s+)/)) {
        if (token === "") continue;
        const emoteUrl = apiState.thirdPartyEmotes.get(token);
        if (emoteUrl) {
          parts.push({ kind: "emote", name: token, url: emoteUrl });
        } else {
          pushTextPart(token);
        }
      }
    }

    const codePoints = Array.from(String(content || ""));
    const emoteRanges = [];
    if (emotesTag) {
      for (const emoteEntry of String(emotesTag).split("/")) {
        const [emoteId, rangesText] = emoteEntry.split(":");
        if (!emoteId || !rangesText) continue;
        for (const rangeText of rangesText.split(",")) {
          const [startText, endText] = rangeText.split("-");
          const start = Number(startText);
          const end = Number(endText);
          if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
            emoteRanges.push({ emoteId, start, end });
          }
        }
      }
      emoteRanges.sort((firstRange, secondRange) => firstRange.start - secondRange.start);
    }

    let cursor = 0;
    for (const range of emoteRanges) {
      if (range.start < cursor || range.start >= codePoints.length) continue;
      if (range.start > cursor) {
        pushTextWithThirdPartyEmotes(
          codePoints.slice(cursor, range.start).join(""),
        );
      }
      const emoteName = codePoints
        .slice(range.start, Math.min(range.end + 1, codePoints.length))
        .join("");
      parts.push({
        kind: "emote",
        name: emoteName,
        url:
          "https://static-cdn.jtvnw.net/emoticons/v2/" +
          `${encodeURIComponent(range.emoteId)}/default/dark/2.0`,
      });
      cursor = range.end + 1;
    }
    if (cursor < codePoints.length) {
      pushTextWithThirdPartyEmotes(codePoints.slice(cursor).join(""));
    }
    return parts;
  }

  /**
   * アーカイブのコメント1件（GraphQL の node）から部品列を作る。
   * 公式エモートは fragments の emote 付き断片で届く。
   *
   * @param {object} node VideoCommentsByOffsetOrCursor の node
   * @returns {Array<object>} 部品の並び
   */
  function buildPartsFromVodNode(node) {
    const parts = [];
    for (const fragment of node.message?.fragments ?? []) {
      const emoteId = fragment.emote?.emoteID;
      if (emoteId) {
        parts.push({
          kind: "emote",
          name: fragment.text ?? "",
          url:
            "https://static-cdn.jtvnw.net/emoticons/v2/" +
            `${encodeURIComponent(emoteId)}/default/dark/2.0`,
        });
      } else if (fragment.text) {
        // 外部エモートの照合は本文全体の分解と同じ手順を通す。
        for (const part of buildCommentParts(fragment.text, "")) {
          const previousPart = parts[parts.length - 1];
          if (part.kind === "text" && previousPart?.kind === "text") {
            previousPart.text += part.text;
          } else {
            parts.push(part);
          }
        }
      }
    }
    return parts;
  }

  /**
   * アーカイブのコメント1件を、表示側のメッセージ形式へそろえる。
   *
   * @param {object} node VideoCommentsByOffsetOrCursor の node
   * @returns {object} メッセージ
   */
  function vodNodeToMessage(node) {
    const commenter = node.commenter ?? {};
    const login = String(commenter.login || "").toLowerCase();
    return {
      id: node.id || null,
      content: (node.message?.fragments ?? [])
        .map((fragment) => fragment.text ?? "")
        .join(""),
      parts: buildPartsFromVodNode(node),
      isAction: false,
      sender: {
        username: commenter.displayName || login,
        login,
        color: node.message?.userColor || null,
        badgeTypes: [],
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 表示フィルター（連投規制・Bot・非表示リスト・BAN通知）
  // ---------------------------------------------------------------------------

  /**
   * 連投荒らし規制の判定器を作る。
   *
   * 規制の内容:
   *   - 同じ投稿者が同じ本文を10秒以内に繰り返したら、2回目以降を外す。
   *   - 同じ投稿者が3秒の間に6件以上送ったら、6件目以降を外す。
   *
   * @returns {{shouldSuppress: function(string, string, number): boolean,
   *   reset: function(): void}} 判定器
   */
  function createSpamFilter() {
    const recentMessagesBySender = new Map();

    /**
     * このコメントを表示から外すべきか判定する。
     *
     * @param {string} senderKey 投稿者のキー
     * @param {string} content 本文
     * @param {number} nowMilliseconds 現在時刻（ミリ秒）
     * @returns {boolean} 外すべきなら true
     */
    function shouldSuppress(senderKey, content, nowMilliseconds) {
      const recentMessages = (
        recentMessagesBySender.get(senderKey) || []
      ).filter((entry) => nowMilliseconds - entry.timeMilliseconds < 10000);

      const isSameContentRepeated = recentMessages.some(
        (entry) => entry.content === content,
      );
      const messagesWithinThreeSeconds = recentMessages.filter(
        (entry) => nowMilliseconds - entry.timeMilliseconds < 3000,
      ).length;

      recentMessages.push({ content, timeMilliseconds: nowMilliseconds });
      recentMessagesBySender.set(senderKey, recentMessages);

      return isSameContentRepeated || messagesWithinThreeSeconds >= 5;
    }

    /**
     * 判定の記録を空にする（チャンネル切り替え時）。
     */
    function reset() {
      recentMessagesBySender.clear();
    }

    return { shouldSuppress, reset };
  }

  /**
   * 投稿者が Bot かどうかを判定する。
   * Twitch には Bot 専用バッジが無いため、よく知られた Bot 名で判定する。
   * チャンネル固有の Bot は「非表示にする名前」リストで足せる。
   *
   * @param {{login: string, badgeTypes: string[]}} sender 投稿者
   * @returns {boolean} Bot なら true
   */
  function isBotSender(sender) {
    if (!sender) return false;
    const badgeTypes = Array.isArray(sender.badgeTypes)
      ? sender.badgeTypes
      : [];
    if (badgeTypes.includes("bot")) return true;
    const knownBotLogins = new Set([
      "ankhbot",
      "chatbot",
      "deepbot",
      "fossabot",
      "kofistreambot",
      "moobot",
      "nightbot",
      "own3d",
      "scorpbot",
      "sery_bot",
      "soundalerts",
      "stay_hydrated_bot",
      "streamlabs",
      "streamelements",
      "wizebot",
    ]);
    const senderLogin =
      typeof sender.login === "string" ? sender.login.toLowerCase() : "";
    return knownBotLogins.has(senderLogin);
  }

  /**
   * 投稿者が「非表示にする名前」リストに入っているかを判定する。
   * Bot 非表示設定とは独立に、常時適用される NG リストとして使う。
   * login と表示名のどちらで書いても効く。
   *
   * @param {{username: string, login: string}} sender 投稿者
   * @param {string} hiddenNamesText 隠す名前の文字列（カンマ・空白・改行区切り）
   * @returns {boolean} リストに入っていれば true
   */
  function isHiddenNameSender(sender, hiddenNamesText) {
    if (!sender) return false;
    const hiddenNames = new Set(
      String(hiddenNamesText || "")
        .split(/[,、\s]+/)
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name !== ""),
    );
    if (hiddenNames.size === 0) return false;
    const senderNames = [sender.username, sender.login]
      .filter((name) => typeof name === "string")
      .map((name) => name.toLowerCase());
    return senderNames.some((name) => hiddenNames.has(name));
  }

  /**
   * 名前の色を設定していない投稿者へ、Twitch 既定のパレットから色を割り当てる。
   * 同じ login にはいつも同じ色になる。
   *
   * @param {string} login 投稿者の login
   * @returns {string} #rrggbb 形式の色
   */
  function defaultNameColor(login) {
    const palette = [
      "#ff0000",
      "#0000ff",
      "#00ff00",
      "#b22222",
      "#ff7f50",
      "#9acd32",
      "#ff4500",
      "#2e8b57",
      "#daa520",
      "#d2691e",
      "#5f9ea0",
      "#1e90ff",
      "#ff69b4",
      "#8a2be2",
      "#00ff7f",
    ];
    const loginText = String(login || "");
    let hashValue = 0;
    for (let index = 0; index < loginText.length; index += 1) {
      hashValue += loginText.charCodeAt(index);
    }
    return palette[hashValue % palette.length];
  }

  /**
   * BAN・タイムアウトの表示文面を作る。
   *
   * @param {{targetLogin: string|null,
   *   banDurationSeconds: number|null}} clearchatEvent CLEARCHAT イベント
   * @returns {string|null} 表示文面。対象が分からなければ null
   */
  function buildModerationMessage(clearchatEvent) {
    if (!clearchatEvent || !clearchatEvent.targetLogin) return null;
    const targetLogin = clearchatEvent.targetLogin;
    const durationSeconds = clearchatEvent.banDurationSeconds;
    if (!durationSeconds) return `${targetLogin} がBANされました`;
    let durationText;
    if (durationSeconds < 60) {
      durationText = `${durationSeconds}秒間`;
    } else if (durationSeconds < 3600) {
      durationText = `約${Math.round(durationSeconds / 60)}分間`;
    } else {
      const hours = Math.floor(durationSeconds / 3600);
      const minutes = Math.round((durationSeconds % 3600) / 60);
      durationText =
        minutes > 0 ? `約${hours}時間${minutes}分間` : `約${hours}時間`;
    }
    return `${targetLogin} がタイムアウトされました（${durationText}）`;
  }

  /**
   * 滑らかスクロールの次の位置を計算する。
   * 残りの距離に対して一定割合だけ進むため、最初は速く、
   * 最下部へ近づくほどゆっくりになる（行き過ぎることはない）。
   *
   * @param {number} currentScrollTop 現在のスクロール位置（px）
   * @param {number} targetScrollTop 目標のスクロール位置（px）
   * @param {number} elapsedMilliseconds 前回の描画からの経過時間（ミリ秒）
   * @returns {number} 次のスクロール位置（px）
   */
  function calculateSmoothScrollTop(
    currentScrollTop,
    targetScrollTop,
    elapsedMilliseconds,
  ) {
    const remainingDistance = targetScrollTop - currentScrollTop;
    if (Math.abs(remainingDistance) <= 0.5) return targetScrollTop;
    // 描画が長く止まっていた場合でも、一気に飛ばないよう経過時間を抑える。
    const cappedElapsedMilliseconds = Math.min(
      Math.max(elapsedMilliseconds, 0),
      50,
    );
    const progressRatio = 1 - Math.exp(-cappedElapsedMilliseconds / 90);
    const nextScrollTop = currentScrollTop + remainingDistance * progressRatio;
    if (Math.abs(targetScrollTop - nextScrollTop) <= 0.5) {
      return targetScrollTop;
    }
    return nextScrollTop;
  }

  // ---------------------------------------------------------------------------
  // 外部エモート表（7TV / BetterTTV / FrankerFaceZ）
  // ---------------------------------------------------------------------------

  /**
   * GM_xmlhttpRequest で JSON を取得する。
   * ページの CSP に邪魔されないよう、通常の fetch は使わない。
   *
   * @param {string} url 取得先
   * @returns {Promise<object|null>} JSON。失敗したら null
   */
  function fetchJsonViaGm(url) {
    return new Promise((resolve) => {
      if (typeof GM_xmlhttpRequest !== "function") {
        resolve(null);
        return;
      }
      GM_xmlhttpRequest({
        method: "GET",
        url,
        timeout: 15000,
        onload: (response) => {
          try {
            resolve(JSON.parse(response.responseText));
          } catch {
            resolve(null);
          }
        },
        onerror: () => resolve(null),
        ontimeout: () => resolve(null),
      });
    });
  }

  /**
   * 7TV のエモート一覧を表へ入れる。
   *
   * @param {Array<object>} emotes 7TV API の emotes 配列
   */
  function addSevenTvEmotes(emotes) {
    for (const emote of emotes ?? []) {
      const hostUrl = emote.data?.host?.url;
      const files = emote.data?.host?.files ?? [];
      if (!emote.name || !hostUrl || files.length === 0) continue;
      // コメントの大きさには 2x の webp で十分で、通信量も抑えられる。
      const webpFiles = files.filter((file) => file.format === "WEBP");
      const candidateFiles = webpFiles.length > 0 ? webpFiles : files;
      const chosenFile =
        candidateFiles.find((file) => file.name.startsWith("2x.")) ||
        candidateFiles[candidateFiles.length - 1];
      apiState.thirdPartyEmotes.set(
        emote.name,
        `https:${hostUrl}/${chosenFile.name}`,
      );
    }
  }

  /**
   * BetterTTV のエモート一覧を表へ入れる。
   *
   * @param {Array<object>} emotes BTTV API のエモート配列
   */
  function addBttvEmotes(emotes) {
    for (const emote of emotes ?? []) {
      if (!emote.code || !emote.id) continue;
      apiState.thirdPartyEmotes.set(
        emote.code,
        `https://cdn.betterttv.net/emote/${emote.id}/2x.${emote.imageType || "png"}`,
      );
    }
  }

  /**
   * FrankerFaceZ のエモートセットを表へ入れる。
   *
   * @param {object} sets FFZ API の sets オブジェクト
   */
  function addFfzEmotes(sets) {
    for (const set of Object.values(sets ?? {})) {
      for (const emoticon of set.emoticons ?? []) {
        const urls = emoticon.urls ?? {};
        const url = urls["2"] || urls["1"] || urls["4"];
        if (emoticon.name && url) {
          apiState.thirdPartyEmotes.set(
            emoticon.name,
            url.startsWith("//") ? `https:${url}` : url,
          );
        }
      }
    }
  }

  /**
   * 7TV / BTTV / FFZ のグローバル＋チャンネルエモート表を取得する。
   * 取得に失敗したサービスは飛ばす（その分だけ文字のまま表示される）。
   *
   * @param {string} roomId チャンネルの数値ID（IRC タグの room-id）
   */
  async function loadThirdPartyEmoteTable(roomId) {
    if (!roomId || apiState.emoteTableRoomId === roomId) return;
    apiState.emoteTableRoomId = roomId;
    const [
      sevenTvGlobal,
      sevenTvChannel,
      bttvGlobal,
      bttvChannel,
      ffzGlobal,
      ffzRoom,
    ] = await Promise.all([
      fetchJsonViaGm("https://7tv.io/v3/emote-sets/global"),
      fetchJsonViaGm(`https://7tv.io/v3/users/twitch/${roomId}`),
      fetchJsonViaGm("https://api.betterttv.net/3/cached/emotes/global"),
      fetchJsonViaGm(
        `https://api.betterttv.net/3/cached/users/twitch/${roomId}`,
      ),
      fetchJsonViaGm("https://api.frankerfacez.com/v1/set/global"),
      fetchJsonViaGm(`https://api.frankerfacez.com/v1/room/id/${roomId}`),
    ]);
    // チャンネル固有を後に上書きし、同名ならチャンネル側を優先する。
    // サービス間では 7TV > BTTV > FFZ の順に優先する。
    addFfzEmotes(ffzGlobal?.sets);
    addFfzEmotes(ffzRoom?.sets);
    addBttvEmotes(bttvGlobal);
    addBttvEmotes(bttvChannel?.channelEmotes);
    addBttvEmotes(bttvChannel?.sharedEmotes);
    addSevenTvEmotes(sevenTvGlobal?.emotes);
    addSevenTvEmotes(sevenTvChannel?.emote_set?.emotes);
  }

  // ---------------------------------------------------------------------------
  // ライブ IRC 接続
  // ---------------------------------------------------------------------------

  /**
   * IRC から届いた1行を処理する。
   *
   * @param {string} line IRC の行
   */
  function handleIrcLine(line) {
    const event = ircLineToEvent(line);
    if (!event) return;

    if (event.kind === "ping") {
      apiState.socket?.send("PONG :tmi.twitch.tv");
      return;
    }

    if (event.kind === "roomstate") {
      if (event.roomId) loadThirdPartyEmoteTable(event.roomId);
      return;
    }

    if (event.kind === "comment") {
      appendComment(event.message);
      return;
    }

    if (event.kind === "deleted" && event.messageId) {
      const deletedElement = commentInner?.querySelector(
        `[data-message-id="${CSS.escape(event.messageId)}"]`,
      );
      if (deletedElement) applyDeletedCommentMode(deletedElement);
      return;
    }

    if (event.kind === "clearchat") {
      if (!event.targetLogin) {
        // 対象なしはチャット全体のクリア。
        clearComments();
        appendSystemRow("チャットがクリアされました");
        return;
      }
      // BAN・タイムアウトされた人の表示済みコメントにも、
      // 削除されたコメントと同じ扱いを適用する（Twitch 本体と同じ動き）。
      for (const commentElement of commentInner?.querySelectorAll(
        `.${SCRIPT_NAME}-comment[data-sender-login="${CSS.escape(event.targetLogin)}"]`,
      ) ?? []) {
        applyDeletedCommentMode(commentElement);
      }
      const moderationMessage = buildModerationMessage(event);
      if (moderationMessage && config.showModerationMessages) {
        appendSystemRow(moderationMessage);
      }
    }
  }

  /**
   * IRC 接続とアーカイブ取得を止める（チャンネル切り替え・離脱時）。
   */
  function disconnectApi() {
    apiState.generation += 1;
    apiState.channel = null;
    if (apiState.reconnectTimerId !== null) {
      clearTimeout(apiState.reconnectTimerId);
      apiState.reconnectTimerId = null;
    }
    if (apiState.socket) {
      apiState.socket.onclose = null;
      apiState.socket.close();
      apiState.socket = null;
    }
    if (apiState.archive?.timerId != null) {
      clearInterval(apiState.archive.timerId);
    }
    apiState.archive = null;
    apiState.archiveVideoId = null;
    apiState.seenMessageIds.clear();
    apiState.thirdPartyEmotes.clear();
    apiState.emoteTableRoomId = null;
    spamFilter.reset();
  }

  /**
   * 現在の URL に合わせて、ライブ IRC かアーカイブ取得を始める。
   * 既に同じ対象へ接続中なら何もしない。
   */
  function ensureApiConnection() {
    const archiveVideoId = archiveVideoIdFromLocation();
    if (archiveVideoId) {
      if (apiState.archiveVideoId === archiveVideoId) return;
      disconnectApi();
      clearComments();
      apiState.archiveVideoId = archiveVideoId;
      startArchive(archiveVideoId, apiState.generation);
      return;
    }
    const channel = channelFromLocation();
    if (channel === apiState.channel && !apiState.archive) return;
    disconnectApi();
    clearComments();
    if (!channel) return;
    apiState.channel = channel;
    const generation = apiState.generation;

    const socket = new WebSocket("wss://irc-ws.chat.twitch.tv:443");
    apiState.socket = socket;
    socket.onopen = () => {
      const anonymousNick = `justinfan${Math.floor(10000 + Math.random() * 90000)}`;
      socket.send("CAP REQ :twitch.tv/tags twitch.tv/commands");
      socket.send("PASS SCHMOOPIIE");
      socket.send(`NICK ${anonymousNick}`);
      socket.send(`JOIN #${channel}`);
      apiState.reconnectDelayMs = 1000;
    };
    socket.onmessage = (event) => {
      // 1フレームに複数行入ることがある。
      for (const line of String(event.data).split("\r\n")) {
        if (line) handleIrcLine(line);
      }
    };
    socket.onclose = () => {
      if (generation !== apiState.generation) return;
      apiState.reconnectTimerId = setTimeout(() => {
        if (generation !== apiState.generation) return;
        apiState.channel = null;
        ensureApiConnection();
      }, apiState.reconnectDelayMs);
      apiState.reconnectDelayMs = Math.min(apiState.reconnectDelayMs * 2, 30000);
    };
    socket.onerror = () => {
      socket.close();
    };
  }

  // ---------------------------------------------------------------------------
  // アーカイブ（チャットリプレイ）
  // ---------------------------------------------------------------------------

  /**
   * アーカイブのコメントを再生位置に合わせて表示する。
   * Web版プレイヤーが使う GraphQL（VideoCommentsByOffsetOrCursor）を
   * 再生位置のオフセット指定で引き、少し先まで取得しておいて
   * 再生位置に到達したものから表示する。シークしたら取り直す。
   *
   * @param {string} videoId 動画ID
   * @param {number} generation 世代番号
   */
  function startArchive(videoId, generation) {
    // 描画側が掴んでいる本命の動画を優先する（ページ先頭の video は
    // プレビュー等の別要素のことがある）。
    const initialVideo =
      video?.isConnected ? video : document.querySelector("video");
    const archive = {
      videoId,
      buffer: [], // {offsetSeconds, displayOffsetSeconds, node} の列（時刻順）
      history: [], // 表示済みコメント（後方シークで再利用する）
      // 途中から開いた場合は現在の再生位置から取得を始める。
      fetchedFromOffset: initialVideo?.currentTime ?? 0,
      fetchedUntilOffset: initialVideo?.currentTime ?? 0,
      lastCurrentTime: initialVideo?.currentTime ?? null,
      fetching: false,
      // 取得範囲を取り直すたびに増やす。シーク前に投げた取得の応答が
      // 遅れて返ってきても、取得済み範囲の計算へ混ぜないための世代。
      fetchEpoch: 0,
      timerId: null,
      offsetCounts: new Map(), // 同じ秒のコメント数（表示タイミング分散用）
      nextFetchAt: 0, // 取得失敗時の再試行時刻（連打防止）
    };
    apiState.archive = archive;
    archive.timerId = setInterval(() => {
      tickArchive(archive, generation);
    }, 100);
  }

  /**
   * アーカイブ再生の定期処理。先読みと、再生位置に来たコメントの表示。
   *
   * @param {object} archive アーカイブ状態
   * @param {number} generation 世代番号
   */
  function tickArchive(archive, generation) {
    if (generation !== apiState.generation) return;
    const videoElement =
      video?.isConnected ? video : document.querySelector("video");
    if (!videoElement || !Number.isFinite(videoElement.currentTime)) return;
    const currentTime = videoElement.currentTime;

    if (
      archive.lastCurrentTime !== null &&
      Math.abs(currentTime - archive.lastCurrentTime) > 3
    ) {
      // シークしたらパネルを空にして、その位置から流し直す。
      clearComments();
      // シーク先が取得済み範囲内ならバッファを捨てずに再利用する
      // （捨てると再取得の待ち時間だけコメントが止まる）。
      // 範囲外なら、未来ぶんのバッファは残しつつシーク先から取得し直す。
      archive.buffer = [...archive.history, ...archive.buffer]
        .filter((entry) => entry.displayOffsetSeconds >= currentTime - 2)
        .sort(
          (firstEntry, secondEntry) =>
            firstEntry.displayOffsetSeconds - secondEntry.displayOffsetSeconds,
        );
      if (
        currentTime < archive.fetchedFromOffset - 2 ||
        currentTime > archive.fetchedUntilOffset
      ) {
        archive.fetchedFromOffset = currentTime;
        archive.fetchedUntilOffset = currentTime;
        // シーク前に投げた取得の応答を捨てる。捨てないと、古い応答が
        // 取得済み範囲をシーク先より先へ進めてしまい、シーク先付近の
        // コメントが未取得のまま空白になってしばらく流れない。
        archive.fetchEpoch += 1;
        archive.nextFetchAt = 0;
      }
      archive.history = [];
      apiState.seenMessageIds.clear();
    }

    // 取得位置が再生位置より大きく遅れていたら、現在位置へ跳ばして
    // 自己回復する（開始時に動画要素を掴めていない場合など）。
    if (archive.fetchedUntilOffset < currentTime - 30) {
      console.warn(
        `[${SCRIPT_NAME}] アーカイブ取得位置を現在位置へ合わせ直した:`,
        {
          currentTime,
          fetchedFromOffset: archive.fetchedFromOffset,
          fetchedUntilOffset: archive.fetchedUntilOffset,
        },
      );
      clearComments();
      archive.buffer = [];
      archive.history = [];
      archive.fetchedFromOffset = currentTime;
      archive.fetchedUntilOffset = currentTime;
      archive.fetchEpoch += 1;
      archive.nextFetchAt = 0;
      apiState.seenMessageIds.clear();
    }
    archive.lastCurrentTime = currentTime;

    fetchArchiveAhead(archive, generation, currentTime);

    while (archive.buffer.length > 0) {
      const head = archive.buffer[0];
      if (head.displayOffsetSeconds > currentTime + 0.2) break;
      archive.buffer.shift();
      archive.history.push(head);
      if (archive.history.length > 5000) archive.history.shift();
      if (head.offsetSeconds < currentTime - 10) continue;
      appendComment(vodNodeToMessage(head.node), { isArchive: true });
    }
  }

  /**
   * 再生位置の少し先までのコメントを GraphQL で取得してバッファへ入れる。
   *
   * @param {object} archive アーカイブ状態
   * @param {number} generation 世代番号
   * @param {number} currentTime 現在の再生位置（秒）
   */
  async function fetchArchiveAhead(archive, generation, currentTime) {
    if (archive.fetching) return;
    if (Date.now() < archive.nextFetchAt) return;
    if (archive.fetchedUntilOffset >= currentTime + 180) return;
    archive.fetching = true;
    const fetchEpoch = archive.fetchEpoch;
    try {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        if (generation !== apiState.generation) return;
        if (fetchEpoch !== archive.fetchEpoch) return;
        if (archive.fetchedUntilOffset >= currentTime + 180) break;
        const response = await fetch("https://gql.twitch.tv/gql", {
          method: "POST",
          signal: AbortSignal.timeout(10000),
          headers: {
            "Content-Type": "application/json",
            "Client-ID": "kd1unb4b3q4t58fwlpcbzcbnm76a8fp",
          },
          body: JSON.stringify({
            operationName: "VideoCommentsByOffsetOrCursor",
            variables: {
              videoID: archive.videoId,
              contentOffsetSeconds: Math.floor(archive.fetchedUntilOffset),
            },
            extensions: {
              persistedQuery: {
                version: 1,
                sha256Hash:
                  "b70a3591ff0f4e0313d126c6a1502d79a1c02baebb288227c582044aa76adf6a",
              },
            },
          }),
        });
        // シークで取得範囲を取り直していたら、この応答は捨てる。
        if (fetchEpoch !== archive.fetchEpoch) return;
        if (!response.ok) {
          console.warn(
            `[${SCRIPT_NAME}] アーカイブ取得失敗: HTTP`,
            response.status,
          );
          archive.nextFetchAt = Date.now() + 5000;
          break;
        }
        const responseJson = await response.json();
        if (generation !== apiState.generation) return;
        if (fetchEpoch !== archive.fetchEpoch) return;
        const videoData = responseJson?.data?.video;
        if (!videoData) {
          console.warn(
            `[${SCRIPT_NAME}] アーカイブ取得失敗: 応答に動画データなし`,
          );
          archive.nextFetchAt = Date.now() + 5000;
          break;
        }
        // チャンネルIDが分かるので、外部エモート表も引いておく。
        const roomId = videoData.creator?.id;
        if (roomId) loadThirdPartyEmoteTable(roomId);
        const edges = videoData.comments?.edges ?? [];
        let lastOffset = null;
        for (const edge of edges) {
          const node = edge?.node;
          if (!node || !Number.isFinite(node.contentOffsetSeconds)) continue;
          lastOffset = node.contentOffsetSeconds;
          if (node.contentOffsetSeconds >= archive.fetchedUntilOffset - 1) {
            // 時刻は秒単位でしか分からないので、同じ秒のコメントは
            // 1秒の中へ少しずつずらして表示する（一斉に出るのを防ぐ）。
            const sameSecondCount =
              archive.offsetCounts.get(node.contentOffsetSeconds) ?? 0;
            archive.offsetCounts.set(
              node.contentOffsetSeconds,
              sameSecondCount + 1,
            );
            archive.buffer.push({
              offsetSeconds: node.contentOffsetSeconds,
              displayOffsetSeconds:
                node.contentOffsetSeconds +
                Math.min(sameSecondCount * 0.15, 0.9),
              node,
            });
          }
        }
        archive.buffer.sort(
          (firstEntry, secondEntry) =>
            firstEntry.displayOffsetSeconds - secondEntry.displayOffsetSeconds,
        );
        if (!videoData.comments?.pageInfo?.hasNextPage) {
          archive.fetchedUntilOffset = currentTime + 3600;
          break;
        }
        if (lastOffset !== null && lastOffset >= archive.fetchedUntilOffset) {
          archive.fetchedUntilOffset = lastOffset + 1;
        } else {
          archive.fetchedUntilOffset += 30;
        }
        // 直近60秒ぶん確保できたら、残りの先読みは間隔を空けて行う。
        if (archive.fetchedUntilOffset >= currentTime + 60) {
          archive.nextFetchAt = Date.now() + 1500;
          break;
        }
      }
    } catch (error) {
      // シーク前の取得の失敗で、シーク先の取得まで遅らせない。
      if (fetchEpoch !== archive.fetchEpoch) return;
      // タイムアウト等。少し待ってから再試行する（連打で悪化させない）。
      console.warn(`[${SCRIPT_NAME}] アーカイブ取得失敗:`, error);
      archive.nextFetchAt = Date.now() + 5000;
    } finally {
      archive.fetching = false;
    }
  }

  // ---------------------------------------------------------------------------
  // パネル表示
  // ---------------------------------------------------------------------------

  /**
   * パネルとコメント一覧の要素を作る。
   * 一覧は内側の要素を下寄せにし、新着が下に付いて上へ押し上がる形にする。
   *
   * @returns {HTMLElement} パネル要素
   */
  function createPanel() {
    const panelElement = document.createElement("div");
    panelElement.id = SCRIPT_NAME;
    panelElement.setAttribute("aria-hidden", "true");

    commentList = document.createElement("div");
    commentList.className = `${SCRIPT_NAME}-list`;
    commentInner = document.createElement("div");
    commentInner.className = `${SCRIPT_NAME}-inner`;
    commentList.appendChild(commentInner);
    panelElement.appendChild(commentList);
    return panelElement;
  }

  /**
   * 設定をパネルへ反映する（位置・大きさ・色・不透明度・表示切替）。
   *
   * @param {object} [options] 反映方法の指定
   * @param {boolean} [options.preserveDeletedRows] 削除済みコメント行を
   *   消さずに残す（設定プレビュー中は、キャンセルで戻せるよう消さない）
   */
  function applySettingsToPanel(options = {}) {
    updateToggleButton();
    // 設定ダイアログは、プレビュー中のパネルと反対側へ出す。
    const settingsDialog = document.getElementById(`${SCRIPT_NAME}Settings`);
    if (settingsDialog) {
      settingsDialog.style.left = config.side === "right" ? "16px" : "auto";
      settingsDialog.style.right = config.side === "left" ? "16px" : "auto";
    }
    if (!panel) return;
    const margin = config.panelMargin;
    panel.style.display = config.show ? "" : "none";
    panel.style.left = config.side === "left" ? `${margin}px` : "auto";
    panel.style.right = config.side === "right" ? `${margin}px` : "auto";
    panel.style.bottom = `${margin}px`;
    panel.style.width = `min(${config.panelWidth}px, calc(100% - ${margin * 2}px))`;
    panel.style.height = `calc(${config.panelHeightPercent}% - ${margin * 2}px)`;
    panel.style.backgroundColor = hexColorToRgba(
      config.backgroundColor,
      config.backgroundOpacity,
    );
    panel.style.setProperty(
      "--overlay-text-color",
      hexColorToRgba(config.textColor, config.textOpacity),
    );
    panel.style.setProperty(
      "--overlay-text-opacity",
      String(config.textOpacity / 100),
    );
    panel.style.setProperty("--overlay-link-color", config.linkColor);
    panel.style.setProperty("--overlay-font-size", `${config.fontSize}px`);
    panel.style.setProperty("--overlay-font-weight", config.fontWeight);
    panel.style.setProperty("--overlay-comment-gap", `${config.commentGap}px`);
    panel.classList.toggle(`${SCRIPT_NAME}-hide-name`, config.hideSenderName);
    panel.classList.toggle(`${SCRIPT_NAME}-hide-emote`, config.hideEmote);
    panel.classList.toggle(
      `${SCRIPT_NAME}-deleted-strikethrough`,
      config.deletedCommentMode === "strikethrough",
    );
    if (config.deletedCommentMode === "hide" && !options.preserveDeletedRows) {
      // 取り消し線で残していた削除済みコメントも、非表示へ切り替えたら消す。
      for (const deletedElement of commentInner.querySelectorAll(
        `.${SCRIPT_NAME}-comment.is-deleted`,
      )) {
        deletedElement.remove();
      }
    }
    if (!config.smoothScroll) cancelSmoothScroll();
    scrollListToBottom({ instant: true });
  }

  /**
   * コメント1件分の要素を作る。
   *
   * @param {object} message コメント
   * @returns {HTMLElement} コメント行の要素
   */
  function createCommentElement(message) {
    const commentElement = document.createElement("div");
    commentElement.className = message.isAction
      ? `${SCRIPT_NAME}-comment is-action`
      : `${SCRIPT_NAME}-comment`;
    if (message.id) commentElement.dataset.messageId = message.id;
    if (message.sender.login) {
      commentElement.dataset.senderLogin = message.sender.login;
    }

    const senderElement = document.createElement("span");
    senderElement.className = `${SCRIPT_NAME}-sender`;
    senderElement.textContent = message.sender.username;
    senderElement.style.color =
      message.sender.color || defaultNameColor(message.sender.login);
    commentElement.appendChild(senderElement);

    const bodyElement = document.createElement("span");
    bodyElement.className = `${SCRIPT_NAME}-body`;
    const commentParts =
      message.parts ?? buildCommentParts(message.content, message.emotesTag);
    for (const part of commentParts) {
      if (part.kind === "text") {
        for (const textPart of splitTextWithUrls(part.text)) {
          if (textPart.kind === "url") {
            // パネルはマウス操作を素通しするため、リンクは色だけ付けて
            // クリックはできない（動画の操作を邪魔しないための割り切り）。
            const linkElement = document.createElement("span");
            linkElement.className = `${SCRIPT_NAME}-link`;
            linkElement.textContent = textPart.text;
            bodyElement.appendChild(linkElement);
          } else {
            bodyElement.appendChild(document.createTextNode(textPart.text));
          }
        }
      } else {
        const emoteImageElement = document.createElement("img");
        emoteImageElement.className = `${SCRIPT_NAME}-emote`;
        emoteImageElement.src = part.url;
        emoteImageElement.alt = part.name;
        emoteImageElement.title = part.name;
        emoteImageElement.loading = "lazy";
        // 画像が取れなければ、元の文字のまま出す。
        emoteImageElement.addEventListener("error", () => {
          emoteImageElement.replaceWith(document.createTextNode(part.name));
        });
        bodyElement.appendChild(emoteImageElement);
      }
    }
    commentElement.appendChild(bodyElement);
    return commentElement;
  }

  /**
   * コメントを1件表示する。重複とフィルターに当たるものは出さない。
   *
   * @param {object} message コメント
   * @param {{isArchive: boolean}} [options] アーカイブ再生中かどうか
   *   （連投規制はアーカイブには効かせない）
   */
  function appendComment(message, options = { isArchive: false }) {
    if (!commentInner) return;
    if (message.id) {
      if (apiState.seenMessageIds.has(message.id)) return;
      apiState.seenMessageIds.add(message.id);
      if (apiState.seenMessageIds.size > SEEN_MESSAGE_ID_LIMIT) {
        apiState.seenMessageIds.delete(
          apiState.seenMessageIds.values().next().value,
        );
      }
    }

    // 「非表示にする名前」は Bot 非表示設定とは独立に常時適用する。
    if (isHiddenNameSender(message.sender, config.extraBotNames)) return;
    if (config.hideBotComments && isBotSender(message.sender)) return;
    if (
      config.spamFilterEnabled &&
      !options.isArchive &&
      spamFilter.shouldSuppress(
        message.sender.login || message.sender.username,
        message.content,
        Date.now(),
      )
    ) {
      return;
    }

    commentInner.appendChild(createCommentElement(message));
    trimCommentRows();
    scrollListToBottom();
  }

  /**
   * システム行（チャットクリア・BAN通知など）を表示する。
   *
   * @param {string} text 文言
   */
  function appendSystemRow(text) {
    if (!commentInner) return;
    const systemRowElement = document.createElement("div");
    systemRowElement.className = `${SCRIPT_NAME}-system`;
    systemRowElement.textContent = text;
    commentInner.appendChild(systemRowElement);
    trimCommentRows();
    scrollListToBottom();
  }

  /**
   * 行数が増えすぎたら古い方から外す。
   */
  function trimCommentRows() {
    while (commentInner.childElementCount > MAX_COMMENT_ROWS) {
      commentInner.firstElementChild.remove();
    }
  }

  /**
   * 表示中のコメントをすべて消す（チャンネル切り替え・シーク時）。
   */
  function clearComments() {
    cancelSmoothScroll();
    if (commentInner) commentInner.textContent = "";
    if (commentList) commentList.scrollTop = 0;
  }

  /**
   * 削除されたコメントへ、設定どおりの扱いを適用する。
   *
   * @param {HTMLElement} commentElement 対象のコメント要素
   */
  function applyDeletedCommentMode(commentElement) {
    if (config.deletedCommentMode === "hide") {
      commentElement.remove();
    } else {
      commentElement.classList.add("is-deleted");
    }
  }

  /**
   * 進行中の滑らかスクロールを止める。
   */
  function cancelSmoothScroll() {
    if (smoothScrollFrameId !== null) {
      cancelAnimationFrame(smoothScrollFrameId);
      smoothScrollFrameId = null;
    }
    smoothScrollLastTimestamp = null;
  }

  /**
   * 滑らかスクロールを1コマ進める。
   * 目標位置は毎コマ計算し直すため、途中で新着が増えても追いかけ続けられる。
   *
   * @param {number} timestamp requestAnimationFrame が渡す時刻（ミリ秒）
   */
  function advanceSmoothScroll(timestamp) {
    if (!commentList) {
      cancelSmoothScroll();
      return;
    }
    const elapsedMilliseconds =
      smoothScrollLastTimestamp === null
        ? 16
        : timestamp - smoothScrollLastTimestamp;
    smoothScrollLastTimestamp = timestamp;

    const targetScrollTop =
      commentList.scrollHeight - commentList.clientHeight;
    const nextScrollTop = calculateSmoothScrollTop(
      commentList.scrollTop,
      targetScrollTop,
      elapsedMilliseconds,
    );
    commentList.scrollTop = nextScrollTop;

    if (Math.abs(targetScrollTop - nextScrollTop) <= 0.5) {
      cancelSmoothScroll();
      return;
    }
    smoothScrollFrameId = requestAnimationFrame(advanceSmoothScroll);
  }

  /**
   * コメント一覧を最下部へスクロールする。
   *
   * @param {{instant: boolean}} [options] instant が true なら設定によらず
   *   一気に合わせる（設定変更直後など）
   */
  function scrollListToBottom(options = { instant: false }) {
    if (!commentList) return;
    if (!config.smoothScroll || options.instant) {
      cancelSmoothScroll();
      commentList.scrollTop = commentList.scrollHeight;
      return;
    }
    const targetScrollTop =
      commentList.scrollHeight - commentList.clientHeight;
    const distanceFromBottom = targetScrollTop - commentList.scrollTop;
    if (distanceFromBottom <= 0.5) {
      cancelSmoothScroll();
      commentList.scrollTop = targetScrollTop;
      return;
    }
    if (distanceFromBottom > commentList.clientHeight) {
      // 1画面より遠いときは、途中を全部流さず1画面手前まで飛んでから寄せる。
      commentList.scrollTop = targetScrollTop - commentList.clientHeight;
    }
    if (smoothScrollFrameId === null) {
      smoothScrollLastTimestamp = null;
      smoothScrollFrameId = requestAnimationFrame(advanceSmoothScroll);
    }
  }

  /**
   * パネルと設定ダイアログのスタイルを入れる。
   */
  function addStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${SCRIPT_NAME} {
        pointer-events: none;
        position: absolute;
        z-index: 99999;
        box-sizing: border-box;
        border-radius: 8px;
        overflow: hidden;
        font-family: Inter, "Segoe UI", "Hiragino Kaku Gothic ProN",
          Meiryo, sans-serif;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-list {
        height: 100%;
        overflow-y: auto;
        scrollbar-width: none;
        padding: 10px 12px;
        box-sizing: border-box;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-list::-webkit-scrollbar {
        display: none;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-inner {
        min-height: 100%;
        display: flex;
        flex-direction: column;
        justify-content: flex-end;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-comment {
        margin-bottom: var(--overlay-comment-gap);
        line-height: 1.45;
        overflow-wrap: anywhere;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-sender {
        display: block;
        font-size: calc(var(--overlay-font-size) * 0.72);
        font-weight: bold;
        margin-bottom: 1px;
        opacity: var(--overlay-text-opacity);
      }
      #${SCRIPT_NAME}.${SCRIPT_NAME}-hide-name .${SCRIPT_NAME}-sender {
        display: none;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-body {
        font-size: var(--overlay-font-size);
        font-weight: var(--overlay-font-weight);
        color: var(--overlay-text-color);
        white-space: pre-wrap;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-link {
        color: var(--overlay-link-color);
        text-decoration: underline;
        word-break: break-all;
      }
      #${SCRIPT_NAME} img.${SCRIPT_NAME}-emote {
        /* サイト側の全体CSSで img が block になっている場合の打ち消し。
           block のままだとスタンプ1個ごとに改行されてしまう。 */
        display: inline-block;
        width: auto;
        height: 1.35em;
        vertical-align: -0.3em;
        margin: 0 1px;
        opacity: var(--overlay-text-opacity);
      }
      #${SCRIPT_NAME}.${SCRIPT_NAME}-hide-emote img.${SCRIPT_NAME}-emote {
        display: none;
      }
      #${SCRIPT_NAME}.${SCRIPT_NAME}-deleted-strikethrough
        .${SCRIPT_NAME}-comment.is-deleted {
        opacity: 0.55;
      }
      #${SCRIPT_NAME}.${SCRIPT_NAME}-deleted-strikethrough
        .${SCRIPT_NAME}-comment.is-deleted .${SCRIPT_NAME}-sender,
      #${SCRIPT_NAME}.${SCRIPT_NAME}-deleted-strikethrough
        .${SCRIPT_NAME}-comment.is-deleted .${SCRIPT_NAME}-body {
        text-decoration: line-through;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-comment.is-action .${SCRIPT_NAME}-body {
        font-style: italic;
      }
      #${SCRIPT_NAME} .${SCRIPT_NAME}-system {
        margin-bottom: var(--overlay-comment-gap);
        font-size: calc(var(--overlay-font-size) * 0.8);
        color: #aaaaaa;
        opacity: var(--overlay-text-opacity);
      }
      /* Kickコメントスクロール（API版）の設定パネルと同じ見た目にそろえる。 */
      dialog#${SCRIPT_NAME}Settings {
        position: fixed;
        top: 64px;
        margin: 0;
        color: #e8ecef;
        background: #1f2428;
        border: 1px solid #3a4249;
        border-radius: 10px;
        padding: 14px 16px;
        width: min(92vw, 320px);
        max-height: calc(100vh - 80px);
        overflow-y: auto;
        font: 13px/1.5 sans-serif;
        box-shadow: 0 8px 28px rgba(0, 0, 0, .5);
      }
      /* 設定のプレビューが見えるよう、背景は薄く暗くするだけにする。 */
      dialog#${SCRIPT_NAME}Settings::backdrop { background: rgba(0, 0, 0, .25); }
      #${SCRIPT_NAME}Settings form { display: grid; gap: 6px; }
      #${SCRIPT_NAME}Settings h2 {
        font-size: 14px;
        font-weight: bold;
        margin: 0 0 4px;
      }
      /* ラベルと入力欄を横並びにして、縦の長さを抑える。 */
      #${SCRIPT_NAME}Settings label {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        min-height: 26px;
      }
      #${SCRIPT_NAME}Settings input, #${SCRIPT_NAME}Settings select {
        box-sizing: border-box;
        width: 110px;
        flex: none;
        font: inherit;
        background: #12161a;
        color: #e8ecef;
        border: 1px solid #3a4249;
        border-radius: 6px;
        padding: 4px 6px;
        text-align: right;
      }
      #${SCRIPT_NAME}Settings input[type="text"] {
        width: 160px;
        text-align: left;
      }
      #${SCRIPT_NAME}Settings input[type="color"] {
        width: 64px;
        height: 26px;
        padding: 2px;
      }
      #${SCRIPT_NAME}Settings input[type="checkbox"] {
        width: 16px;
        height: 16px;
        margin: 0;
        padding: 0;
      }
      #${SCRIPT_NAME}Settings .${SCRIPT_NAME}-buttons {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
        margin-top: 10px;
      }
      #${SCRIPT_NAME}Settings .${SCRIPT_NAME}-buttons button {
        background: #2c343b;
        color: #e8ecef;
        border: 1px solid #3a4249;
        border-radius: 6px;
        padding: 5px 10px;
        font: inherit;
        cursor: pointer;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------------------------------------------------------------------------
  // プレイヤーへの取り付けとページ監視
  // ---------------------------------------------------------------------------

  /**
   * 表示中の要素を候補から選ぶ（プレイヤーUIが複数ある場合の対策）。
   *
   * @param {Iterable<HTMLElement>} elements 候補
   * @returns {HTMLElement|null} 表示中の要素。無ければ先頭か null
   */
  function getVisibleElement(elements) {
    const candidates = Array.from(elements);
    return (
      candidates.find((element) => {
        const styles = window.getComputedStyle(element);
        return (
          styles.display !== "none" &&
          styles.visibility !== "hidden" &&
          styles.opacity !== "0" &&
          element.getClientRects().length > 0
        );
      }) ||
      candidates[0] ||
      null
    );
  }

  /**
   * プレイヤーのコントロールへ表示切替ボタンを入れる。
   * 設定はプレイヤーの設定メニューと Tampermonkey メニューから開ける。
   */
  function installControls() {
    const deadline = performance.now() + 5000;
    const install = () => {
      const controls = getVisibleElement(
        screen?.querySelectorAll(".player-controls__right-control-group") || [],
      );
      const nativeSettingsButton = getVisibleElement(
        controls?.querySelectorAll(
          'button[data-a-target="player-settings-button"]',
        ) || [],
      );
      if (!controls) return false;

      let button = document.getElementById(`${SCRIPT_NAME}ToggleButton`);
      if (!button) {
        const wrapper = document.createElement("div");
        wrapper.dataset.from = SCRIPT_NAME;
        const nativeWrapper = nativeSettingsButton?.closest(
          ".player-controls__right-control-group > div",
        );
        if (nativeWrapper) wrapper.className = nativeWrapper.className;

        button = document.createElement("button");
        button.id = `${SCRIPT_NAME}ToggleButton`;
        button.type = "button";
        button.title = "コメントオーバーレイを表示・非表示";
        button.setAttribute("aria-label", button.title);
        button.textContent = "💬";
        if (nativeSettingsButton) {
          button.className = nativeSettingsButton.className;
        }
        button.addEventListener("click", togglePanel);
        wrapper.appendChild(button);
        controls.insertBefore(wrapper, nativeWrapper || null);
      }
      updateToggleButton();
      nativeSettingsButton?.removeEventListener("click", showPlayerSettings);
      nativeSettingsButton?.addEventListener("click", showPlayerSettings);
      return true;
    };

    const watch = () => {
      if (install() || performance.now() >= deadline) {
        controlsFrame = null;
        return;
      }
      controlsFrame = requestAnimationFrame(watch);
    };
    watch();
  }

  /**
   * 表示切替ボタンの見た目を設定へ合わせる。
   */
  function updateToggleButton() {
    const button = document.getElementById(`${SCRIPT_NAME}ToggleButton`);
    if (!button) return;
    button.style.opacity = config.show ? "1" : "0.5";
    button.setAttribute("aria-pressed", String(config.show));
  }

  /**
   * パネルの表示・非表示を切り替える。
   */
  function togglePanel() {
    config = { ...config, show: !config.show };
    saveSettings();
    applySettingsToPanel();
  }

  /**
   * プレイヤーの設定メニューが開いたら、設定項目を差し込む。
   */
  function showPlayerSettings() {
    if (menuFrame) cancelAnimationFrame(menuFrame);
    const deadline = performance.now() + 1000;
    const inject = () => {
      const menu = getVisibleElement(
        document.querySelectorAll('div[data-a-target="player-settings-menu"]'),
      );
      if (menu) {
        injectPlayerSettings(menu);
        menuFrame = null;
        return;
      }
      if (performance.now() < deadline) {
        menuFrame = requestAnimationFrame(inject);
      } else {
        menuFrame = null;
      }
    };
    menuFrame = requestAnimationFrame(inject);
  }

  /**
   * プレイヤーの設定メニューへ「コメントオーバーレイ設定」を足す。
   *
   * @param {HTMLElement} menu 設定メニュー要素
   */
  function injectPlayerSettings(menu) {
    if (menu.querySelector(`[data-from="${SCRIPT_NAME}"]`)) return;
    const template = menu.querySelector('[role="menuitem"]:last-of-type');
    if (!template) return;
    const separatorTemplate = menu.querySelector('[role="separator"]');
    if (separatorTemplate) {
      const separator = separatorTemplate.cloneNode(true);
      separator.dataset.from = SCRIPT_NAME;
      menu.appendChild(separator);
    }
    const item = template.cloneNode(true);
    item.dataset.from = SCRIPT_NAME;
    item.querySelector("div")?.replaceChildren("コメントオーバーレイ設定");
    item.addEventListener("click", openSettings);
    menu.appendChild(item);
  }

  /**
   * プレイヤーが差し替わっていたらパネルを取り付け直す。
   * チャット欄の有無には依存しない（折りたたんでいても表示できる）。
   */
  function mountIfNeeded() {
    const nextScreen = document.querySelector(PLAYER_SELECTOR);
    const nextVideo = nextScreen?.querySelector("video") || null;
    const urlChanged = mountedUrl !== location.href;

    if (!nextScreen || !nextVideo) {
      // 配信ページ以外では接続も止める。
      if (urlChanged) {
        mountedUrl = location.href;
        disconnectApi();
        clearComments();
      }
      return;
    }
    if (
      nextScreen === screen &&
      nextVideo === video &&
      panel?.isConnected &&
      !urlChanged
    ) {
      ensureApiConnection();
      return;
    }

    teardownPlayer();
    screen = nextScreen;
    video = nextVideo;
    mountedUrl = location.href;
    panel = createPanel();
    screen.appendChild(panel);
    applySettingsToPanel();
    ensureApiConnection();
    installControls();
  }

  /**
   * プレイヤー側の取り付けを片付ける。
   */
  function teardownPlayer() {
    cancelSmoothScroll();
    if (controlsFrame) cancelAnimationFrame(controlsFrame);
    if (menuFrame) cancelAnimationFrame(menuFrame);
    controlsFrame = null;
    menuFrame = null;
    panel?.remove();
    panel = null;
    commentList = null;
    commentInner = null;
    screen = null;
    video = null;
    document
      .querySelector(`#${SCRIPT_NAME}ToggleButton`)
      ?.closest(`[data-from="${SCRIPT_NAME}"]`)
      ?.remove();
  }

  /**
   * 取り付け確認を次の描画へまとめて予約する。
   */
  function queueDiscovery() {
    if (discoveryQueued) return;
    discoveryQueued = true;
    requestAnimationFrame(() => {
      discoveryQueued = false;
      mountIfNeeded();
    });
  }

  /**
   * ページの変化（SPA遷移・プレイヤー差し替え）を見張る。
   */
  function observePage() {
    if (pageObserver || !document.body) return;
    pageObserver = new MutationObserver((mutations) => {
      const playerWasReplaced = !screen?.isConnected || !video?.isConnected;
      const urlChanged = mountedUrl !== location.href;
      if (playerWasReplaced || urlChanged) {
        queueDiscovery();
        return;
      }
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) {
          if (!(node instanceof Element)) continue;
          // プレイヤー内の更新（チャットやUI）は対象外。
          if (screen?.contains(node)) continue;
          if (
            node.matches(PLAYER_SELECTOR) ||
            node.querySelector(PLAYER_SELECTOR)
          ) {
            queueDiscovery();
            return;
          }
        }
      }
    });
    pageObserver.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("popstate", queueDiscovery);
    window.addEventListener("hashchange", queueDiscovery);
    window.addEventListener("pagehide", () => {
      pageObserver?.disconnect();
      pageObserver = null;
      disconnectApi();
      teardownPlayer();
    });
  }

  /**
   * ページ監視が取りこぼした差し替えを、数秒間隔の軽い確認で拾う保険。
   */
  function startWatchdog() {
    if (watchdogTimer) return;
    watchdogTimer = setInterval(() => {
      if (
        mountedUrl !== location.href ||
        (screen && (!screen.isConnected || !video?.isConnected || !panel?.isConnected))
      ) {
        queueDiscovery();
        return;
      }
      if (screen) ensureApiConnection();
    }, 3000);
  }

  // ---------------------------------------------------------------------------
  // 設定ダイアログ
  // ---------------------------------------------------------------------------

  /**
   * 設定フォームの入力値を設定として読み取る。
   *
   * @param {HTMLFormElement} form 設定フォーム
   * @param {Array} fields 設定項目の定義一覧
   * @returns {object} そろえた設定
   */
  function readFormSettings(form, fields) {
    const values = Object.fromEntries(new FormData(form));
    for (const [name, , type] of fields) {
      if (type === "checkbox") values[name] = form.elements[name].checked;
    }
    return normalizeSettings(values);
  }

  /**
   * 設定フォームの入力欄へ設定値を書き込む。
   *
   * @param {HTMLFormElement} form 設定フォーム
   * @param {Array} fields 設定項目の定義一覧
   * @param {object} settings 書き込む設定
   */
  function fillFormSettings(form, fields, settings) {
    for (const [name, , type] of fields) {
      const input = form.elements[name];
      if (type === "checkbox") input.checked = settings[name];
      else input.value = settings[name];
    }
  }

  /**
   * 設定ダイアログを開く。
   * 入力を変えるたびにパネルへ即時プレビューし、「保存」で確定する。
   * キャンセルや Esc で閉じたら、開く前の設定へ戻す。
   */
  function openSettings() {
    const openDialog = document.getElementById(`${SCRIPT_NAME}Settings`);
    if (openDialog) {
      openDialog.showModal?.();
      return;
    }
    const dialog = document.createElement("dialog");
    dialog.id = `${SCRIPT_NAME}Settings`;
    const form = document.createElement("form");
    form.noValidate = true;
    const heading = document.createElement("h2");
    heading.textContent = "コメントオーバーレイ設定";
    heading.style.margin = "0 0 4px";
    form.appendChild(heading);

    const fields = [
      ["show", "コメントを表示する", "checkbox"],
      [
        "side",
        "表示位置",
        "select",
        {
          options: [
            ["left", "左寄せ"],
            ["right", "右寄せ"],
          ],
        },
      ],
      [
        "panelWidth",
        "パネルの幅（px）",
        "number",
        { min: 160, max: 1600, step: 10 },
      ],
      [
        "panelHeightPercent",
        "パネルの高さ（％）",
        "number",
        { min: 20, max: 100, step: 5 },
      ],
      [
        "panelMargin",
        "端からの余白（px）",
        "number",
        { min: 0, max: 200, step: 1 },
      ],
      ["hideSenderName", "名前非表示", "checkbox"],
      ["hideEmote", "エモート非表示", "checkbox"],
      ["spamFilterEnabled", "連投荒らし規制", "checkbox"],
      ["showModerationMessages", "BAN・タイムアウト通知", "checkbox"],
      ["hideBotComments", "Botのコメントを非表示", "checkbox"],
      [
        "extraBotNames",
        "非表示にする名前",
        "text",
        { maxLength: 500, placeholder: "名前をカンマ区切りで" },
      ],
      [
        "deletedCommentMode",
        "削除されたコメント",
        "select",
        {
          options: [
            ["hide", "非表示"],
            ["show", "そのまま表示"],
            ["strikethrough", "取り消し線で表示"],
          ],
        },
      ],
      ["textColor", "文字色", "color"],
      ["backgroundColor", "背景色", "color"],
      ["linkColor", "リンク色", "color"],
      [
        "backgroundOpacity",
        "背景の不透明度（％）",
        "number",
        { min: 0, max: 100, step: 5 },
      ],
      [
        "textOpacity",
        "文字の不透明度（％）",
        "number",
        { min: 0, max: 100, step: 5 },
      ],
      [
        "fontWeight",
        "太さ",
        "select",
        {
          options: [
            ["normal", "標準"],
            ["bold", "ボールド"],
          ],
        },
      ],
      ["fontSize", "文字サイズ（px）", "number", { min: 10, max: 48, step: 1 }],
      [
        "commentGap",
        "コメントの間隔（px）",
        "number",
        { min: 0, max: 60, step: 1 },
      ],
      ["smoothScroll", "滑らかスクロール", "checkbox"],
    ];
    fields.forEach(([name, label, type, attributes]) =>
      form.appendChild(makeField(name, label, type, attributes)),
    );

    // プレビュー前の設定。保存せずに閉じたらここへ戻す。
    const settingsBeforePreview = { ...config };
    let settingsCommitted = false;
    const previewSettings = () => {
      config = readFormSettings(form, fields);
      applySettingsToPanel({ preserveDeletedRows: true });
    };
    form.addEventListener("input", previewSettings);
    form.addEventListener("change", previewSettings);

    const buttons = document.createElement("div");
    buttons.className = `${SCRIPT_NAME}-buttons`;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "キャンセル";
    cancel.addEventListener("click", () => dialog.close());
    const save = document.createElement("button");
    save.type = "submit";
    save.textContent = "保存";
    const reset = document.createElement("button");
    reset.type = "button";
    reset.textContent = "デフォルトに戻す";
    reset.addEventListener("click", () => {
      // 初期値もプレビューとして出し、保存するまでは確定しない。
      fillFormSettings(form, fields, DEFAULT_SETTINGS);
      previewSettings();
    });
    buttons.append(reset, cancel, save);
    form.appendChild(buttons);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      config = readFormSettings(form, fields);
      settingsCommitted = true;
      saveSettings();
      applySettingsToPanel();
      dialog.close();
    });
    dialog.addEventListener("close", () => {
      if (!settingsCommitted) {
        config = settingsBeforePreview;
        applySettingsToPanel();
      }
      dialog.remove();
    });
    dialog.appendChild(form);
    document.body.appendChild(dialog);
    dialog.showModal();
  }

  /**
   * 設定フォームの入力欄を1つ作る。
   *
   * @param {string} name 設定名
   * @param {string} labelText 表示ラベル
   * @param {string} type 入力の種類
   * @param {object} [attributes] 追加属性（select の options を含む）
   * @returns {HTMLElement} ラベル要素
   */
  function makeField(name, labelText, type, attributes = {}) {
    const label = document.createElement("label");
    const text = document.createElement("span");
    text.textContent = labelText;
    const { options = [], ...inputAttributes } = attributes;
    const input = document.createElement(
      type === "select" ? "select" : "input",
    );
    input.name = name;
    if (type !== "select") input.type = type;
    Object.assign(input, inputAttributes);
    if (type === "select") {
      options.forEach(([value, optionLabel]) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = optionLabel;
        input.appendChild(option);
      });
    }
    if (type === "checkbox") input.checked = config[name];
    else input.value = config[name];
    label.append(text, input);
    return label;
  }

  // ---------------------------------------------------------------------------
  // 起動
  // ---------------------------------------------------------------------------

  addStyle();
  if (typeof GM_registerMenuCommand === "function") {
    GM_registerMenuCommand("コメントオーバーレイ設定", openSettings);
    GM_registerMenuCommand(
      "コメントオーバーレイを表示・非表示",
      togglePanel,
    );
  }
  observePage();
  queueDiscovery();
  startWatchdog();
})();
