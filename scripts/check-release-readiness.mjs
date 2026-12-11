// Inspect presence only. Never print or persist credential values.
const signingMode = (process.env.CAGE_MACOS_SIGNING_MODE || 'developer-id').trim();
if (signingMode === 'adhoc') {
  console.log('Ad-hoc (unsigned) macOS release mode selected; skipping Developer ID & notarization secret checks.');
} else if (signingMode === 'developer-id') {
  const required = [
    'CAGE_MACOS_P12_BASE64', 'CAGE_MACOS_P12_PASSWORD', 'CAGE_MACOS_SIGNING_IDENTITY',
    'CAGE_MACOS_NOTARY_KEY_BASE64', 'CAGE_MACOS_NOTARY_KEY_ID', 'CAGE_MACOS_NOTARY_ISSUER_ID',
  ];
  const missing = required.filter(name => !process.env[name]?.trim());
  if (missing.length) {
    console.error(`Configure these cage-release environment secrets/variables before requesting a release:\n${missing.join('\n')}`);
    process.exitCode = 1;
  } else {
    const signingIdentity = process.env.CAGE_MACOS_SIGNING_IDENTITY.trim();
    if (!signingIdentity.startsWith('Developer ID Application:') && !/^[0-9a-f]{40}$/i.test(signingIdentity)) {
      throw new Error('macOS releases require a Developer ID Application identity or 40-character hex certificate fingerprint.');
    }
    console.log('macOS release configuration is present. The build job will verify signing, notarization and corresponding sources.');
  }
} else {
  throw new Error(`Unsupported CAGE_MACOS_SIGNING_MODE: ${signingMode}`);
}
