// The host blocks npm install scripts, so make the bundled ffmpeg executable ourselves and put it on PATH
try {
  const fs = require('fs'), path = require('path');
  const bin = require('@ffmpeg-installer/ffmpeg').path;
  try { fs.chmodSync(bin, 0o755); } catch {}
  if (!process.env.FFMPEG_PATH) process.env.FFMPEG_PATH = bin;
  process.env.PATH = path.dirname(bin) + path.delimiter + process.env.PATH;
} catch {}

// Music is OPTIONAL. If the discord-player packages are not installed (low-memory hosts),
// the bot still runs and the music commands just say music is disabled.
let player, useQueue, enabled = false;

exports.init = async client => {
  try {
    const dp = require('discord-player');
    const { DefaultExtractors } = require('@discord-player/extractor');
    useQueue = dp.useQueue;
    player = new dp.Player(client);
    try { const { YoutubeiExtractor } = require('discord-player-youtubei'); await player.extractors.register(YoutubeiExtractor, {}); }
    catch (e) { console.warn('⚠️ YouTube extractor not loaded — YouTube playback disabled. Reason:', e.message); }
    await player.extractors.loadMulti(DefaultExtractors);
    player.events.on('playerStart', (q, t) => q.metadata?.send(`🎶 Now playing **${t.title}** (${t.duration})`).catch(() => {}));
    const report = (q, e, where) => { console.error(`Player ${where}:`, e); q?.metadata?.send(`❌ Playback ${where}: ${String(e?.message || e).slice(0, 300)}`).catch(() => {}); };
    player.events.on('error', (q, e) => report(q, e, 'error'));
    player.events.on('playerError', (q, e) => report(q, e, 'error'));
    player.events.on('playerSkip', (q, t, reason, desc) => {
      console.error('Track skipped:', t?.title, reason, desc);
      q?.metadata?.send(`⚠️ Skipped **${t?.title}** — ${String(desc || reason).slice(0, 300)}`).catch(() => {});
    });
    // --- Diagnostics: shows whether the voice connection or the audio stream is failing ---
    player.on('debug', m => console.log('[music:player]', m));
    player.events.on('debug', (q, m) => console.log('[music:queue]', m));
    player.events.on('connection', q => {
      console.log('[music] voice connection created');
      const vc = q.dispatcher?.voiceConnection || q.connection;
      vc?.on?.('stateChange', (o, n) => console.log(`[music] voice: ${o.status} -> ${n.status}` + (n.closeCode ? ` (close code ${n.closeCode})` : '')));
      vc?.on?.('error', e => console.error('[music] voice error:', e.message));
    });
    player.events.on('playerFinish', (q, t) => console.log('[music] track finished:', t?.title));
    player.events.on('emptyQueue', () => console.log('[music] queue empty — leaving'));
    player.events.on('disconnect', () => console.log('[music] disconnected from voice'));
    enabled = true;
  } catch (e) { console.warn('ℹ️ Music disabled. Reason:', e.message); }
};

exports.run = async (name, i) => {
  if (!enabled) return i.reply({ content: '🎵 Music is disabled on this host.', ephemeral: true });
  const q = useQueue(i.guildId);
  if (name === 'play') {
    const vc = i.member.voice.channel;
    if (!vc) return i.reply({ content: 'Join a voice channel first.', ephemeral: true });
    await i.deferReply();
    try {
      const { track } = await player.play(vc, i.options.getString('query', true), {
        requestedBy: i.user, nodeOptions: { metadata: i.channel, volume: 50, leaveOnEmptyCooldown: 60000, leaveOnEndCooldown: 60000 },
      });
      return i.editReply(`⏱️ Queued **${track.title}**`);
    } catch (e) { return i.editReply('❌ Could not play: ' + e.message); }
  }
  if (!q) return i.reply({ content: 'Nothing is playing.', ephemeral: true });
  if (i.member.voice.channelId !== q.channel?.id) return i.reply({ content: 'Join my voice channel first.', ephemeral: true });
  switch (name) {
    case 'skip': q.node.skip(); return i.reply('⏭️ Skipped.');
    case 'pause': q.node.setPaused(true); return i.reply('⏸️ Paused.');
    case 'resume': q.node.setPaused(false); return i.reply('▶️ Resumed.');
    case 'stop': q.delete(); return i.reply('⏹️ Stopped and left.');
    case 'volume': q.node.setVolume(i.options.getInteger('level', true)); return i.reply(`🔊 Volume ${i.options.getInteger('level')}%`);
    case 'queue': {
      const t = q.tracks.toArray().slice(0, 10).map((x, n) => `${n + 1}. ${x.title}`).join('\n') || '*empty*';
      return i.reply(`**Now:** ${q.currentTrack?.title}\n**Up next:**\n${t}`);
    }
  }
};
