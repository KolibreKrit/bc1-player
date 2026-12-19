# BC-1 player

Play CDs from a teenage engineering EP/BC-1 through your computer, so you hear the disc and
your game in the same headphones.

**Open it: https://kolibrekrit.github.io/bc1-player/**

## Use it

1. Connect the BC-1's USB-C port to the computer, or to a KVM's USB port.
2. Open the page in Chrome or Edge and press **Connect the BC-1**. Allow the microphone and
   MIDI devices: the BC-1 counts as both.
3. On Windows, turn on the BC-1's sound the first time (see below).
4. Put in a disc and press Play.

The disc plays through your normal output, mixed with everything else. The disc volume slider
only changes the disc. Leave the page open while you play; it can sit in the background.

With a KVM, open the page on both computers. Whichever one has the BC-1 connects to it by itself.

Your keyboard's media keys control the disc too. The line at the bottom of the panel shows the
last one the page received, so you can check that they reach it while a game is in front.

### Turn on the sound in Windows

Windows can list the BC-1 as a CD player and leave its sound disabled. The buttons then work, but
you hear nothing.

1. Press Windows+R, type `mmsys.cpl` and press Enter.
2. Open the Recording tab, right-click the list and tick Show Disabled Devices.
3. Right-click CD Player (BC-1) and choose Enable. The page connects by itself.

## Track names

Search for the album and pick the entry with the same number of tracks as your disc. If a disc is
already playing, click the track you hear. After that you can click any track to play it.

The BC-1 never says which track it is on, so the page works it out from the track lengths, the
skips you make on the page, and the silence between tracks. It can be wrong after you use the
buttons on the BC-1, shuffle, or turn its varispeed knob. Use **Pick the playing track** to
correct it, or click a track to start from there.

When you change the disc, press Stop and then **New disc**.

## Speed and cues

- The varispeed slider does the same as the knob on the BC-1, from 50% to 150%. The page can't
  read the knob, so if the two disagree, press Reset.
- The three cues are the ones on the BC-1. Press a number to jump there. **Set a cue** puts the
  cue in the slot you pick, replacing whatever was there; the page can't tell whether a slot is in
  use. To remove a cue, hold its lit button on the BC-1.

## Good to know

- "Playing" means that sound is arriving.
- The readout under the disc shows the track number and the time into it, once the page knows
  them. The LEDs under it show the level.
- The trace on the disc is the loudness of what you've heard. One turn is a minute, and it grows
  outwards like the data on a real CD.
- To learn device names, the browser briefly opens your default microphone the first time you
  connect. It is closed straight away.
- The audio goes from the BC-1 to your speakers and is not recorded or sent. Album searches go to
  MusicBrainz, and covers come from the Cover Art Archive. Nothing else leaves the page.
- Safari and Firefox can't run it, because they have no MIDI support.

## If something is wrong

| The page says | Try |
| --- | --- |
| Waiting for the BC-1 | Use a regular USB port on the KVM. Ports meant for a keyboard and mouse often ignore other devices. |
| The BC-1's sound is disabled in Windows | Follow [Turn on the sound in Windows](#turn-on-the-sound-in-windows). |
| Can't find the BC-1's sound | Unplug the BC-1 and plug it back in, then check that the computer lists it as a sound input. |
| Microphone access is blocked | Allow the microphone in the site settings next to the address, then reload. |
| Another app is using the BC-1 | Close anything recording from it. On Windows, also turn off exclusive mode in its recording properties. |
| The buttons are off | Allow MIDI devices in the site settings, and close other music apps. |
| The music is too fast or slow | Press Reset next to the varispeed slider. |

## How it works

Plain HTML, CSS and JavaScript with no build step. The sound is a USB audio input opened with
echo cancellation, noise suppression and auto gain turned off. The buttons send MIDI control
changes on channel 1. Only the first four are in the BC-1's guide. The rest were found by testing
one with OS 2.0.0, so an update could change them.

| Control change | Does |
| --- | --- |
| 23 | Play, or pause if the disc is playing |
| 24 | Stop, keeping the position |
| 25, 26 | Next, previous |
| 27 | Speed: 64 is normal, 127 is double, about 16 is still, lower plays backwards (not used here) |
| 28 | Varispeed: 0 is 50%, 64 is 100%, 127 is 150% |
| 52, 53, 54 | Save cue 1, 2, 3 |
| 55, 56, 57 | Jump to cue 1, 2, 3 |

To run it locally, serve the folder and open it on `localhost`:

    python3 -m http.server

To test the track following: `node --test`

Unofficial, and not made by teenage engineering. The font is
[Familjen Grotesk](https://github.com/Familjen-Sthlm/Familjen-Grotesk), under the
[SIL Open Font License](fonts/OFL.txt).
