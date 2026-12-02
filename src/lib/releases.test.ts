import { describe, expect, test } from 'bun:test';
import { whatsNew } from './releases';

const body = `PKU harness v1.0.38 for Android 7.0+.

## 更新内容

- 意见反馈：对 AI 说「给开发者反馈一下……」
- 学生邮箱登录更稳定，以及其他改进。

## What's new

- **Feedback**: ask the AI to send feedback.
- More reliable student mail sign-in, and other improvements.

<details>
<summary>Verification and build details</summary>

| APK | SHA-256 |
|---|---|
| \`a.apk\` | \`00\` |
- not a note
</details>`;

describe('whatsNew', () => {
  test('takes only the bullets of the reader’s language', () => {
    expect(whatsNew(body, 'zh')).toEqual([
      '意见反馈：对 AI 说「给开发者反馈一下……」',
      '学生邮箱登录更稳定，以及其他改进。',
    ]);
    expect(whatsNew(body, 'en')).toEqual([
      'Feedback: ask the AI to send feedback.',
      'More reliable student mail sign-in, and other improvements.',
    ]);
  });

  test('is empty when a release has no such section', () => {
    expect(whatsNew('第一个公开版本。', 'zh')).toEqual([]);
  });
});
