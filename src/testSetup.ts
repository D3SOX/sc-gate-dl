// Tests drive SoundCloud sign-ins with fake pages; never open the real Firefox.
// Live tests need it for the reposts SoundCloud only accepts from Firefox.
if (!process.env.LIVE_TESTS) process.env.SC_GATE_DL_FIREFOX = 'off';
