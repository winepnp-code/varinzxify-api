const friendLink = /^(?:https:\/\/line\.me\/|line:\/\/)ti\/p\/([A-Za-z0-9_-]{1,80})\/?$/;
const messageLink = /(?:\b(?:https?|ftp|line|mailto):|\bwww[.。．]|(?:[\p{L}\p{N}-]+[.。．])+\p{L}{2,}|\b(?:\d{1,3}\.){3}\d{1,3}\b)/iu;

export const LINE_GIFT_MESSAGE_LIMIT = 120;
export const LINE_CONTACT_CODE = /^C[A-Za-z0-9]{4,31}$/i;

export function normalizeLineFriendLink(value: string): string | null {
    const token = friendLink.exec(value.trim())?.[1];
    return token ? `https://line.me/ti/p/${token}` : null;
}

export function validLineGiftMessage(value: string) {
    return Array.from(value).length <= LINE_GIFT_MESSAGE_LIMIT &&
        !messageLink.test(value.normalize("NFKC").replace(/\p{Cf}/gu, ""));
}
