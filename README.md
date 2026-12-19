# BC-1 player

A web player for the teenage engineering EP/BC-1. It plays the disc through your computer and
puts the player's controls on the page.

**Open it: https://kolibrekrit.github.io/bc1-player/**

It needs Chrome or Edge on a computer.

## Use it

1. Connect the BC-1's USB-C port to the computer.
2. Open the page and press **Connect the BC-1**. Allow the microphone and MIDI devices: the BC-1
   counts as both.
3. Put in a disc and press Play.

The disc plays through your normal output, mixed with everything else. The disc volume slider
only changes the disc. Leave the page open while you play; it can sit in the background.

Your keyboard's media keys control the disc too.

## Track names

Search for the album and pick the entry with the same number of tracks as your disc. If a disc is
already playing, click the track you hear. After that you can click any track to play it.

When you change the disc, press Stop and then **New disc**.

## Varispeed and cues

- The varispeed slider does the same as the knob on the BC-1, from 50% to 150%.
- The three cues are the ones on the BC-1. Press a number to jump to that cue. **Set a cue** saves
  the current spot under the number you pick and replaces the cue that was there. To remove a
  cue, hold its lit button on the BC-1.

## Privacy

The sound goes from the BC-1 to your speakers and is not recorded or sent anywhere. Album
searches go to MusicBrainz, and covers come from the Cover Art Archive.

## Troubleshooting

| Problem | Try |
| --- | --- |
| Waiting for the BC-1 | Check that the BC-1 is on, then try another cable or USB port. |
| This browser can't run the BC-1 | Open the page in Chrome or Edge on a computer. |
| Microphone access is blocked | Allow the microphone in the site settings next to the address, then reload. |
| The BC-1's sound is disabled in Windows | Follow [Turn on the sound in Windows](#turn-on-the-sound-in-windows). |
| Can't find the BC-1's sound | Unplug the BC-1 and plug it back in, then check that the computer lists it as a sound input. |
| Another app is using the BC-1 | Close anything recording from it. On Windows, also turn off exclusive mode in its recording properties. |
| The buttons are off | Allow MIDI devices in the site settings, and close other music apps. |
| The wrong track is highlighted | The BC-1 doesn't report its track, so the page keeps count itself. It can lose count after you use the buttons on the BC-1, shuffle, or turn its varispeed knob. Press **Pick the playing track** and click the right one. |
| The music is too fast or slow | The page can't read the varispeed knob on the BC-1. Press Reset next to the varispeed slider. |
| Media keys do nothing | Press one and look at the bottom of the panel, which shows the last media key the page received. If nothing appears, another app or browser tab is receiving them. |
| Another microphone shows as in use for a moment | The first time you connect, the browser opens your default microphone to read the device names, then closes it straight away. |

### Turn on the sound in Windows

Windows can list the BC-1 as a CD player and leave its sound disabled. The buttons then work, but
you hear nothing.

1. Press Windows+R, type `mmsys.cpl` and press Enter.
2. Open the Recording tab, right-click the list and tick Show Disabled Devices.
3. Right-click CD Player (BC-1) and choose Enable. The page connects by itself.

## Development

Plain HTML, CSS and JavaScript with no build step. To run it locally, serve the folder and open it
on `localhost`:

    python3 -m http.server

To test the track following: `node --test`

The buttons send MIDI control changes on channel 1. Only the first four are in the BC-1's guide.
The rest were found by testing one with OS 2.0.0, so an update could change them.

| Control change | Does |
| --- | --- |
| 23 | Play, or pause if the disc is playing |
| 24 | Stop, keeping the position |
| 25, 26 | Next, previous |
| 28 | Varispeed: 0 is 50%, 64 is 100%, 127 is 150% |
| 52, 53, 54 | Save cue 1, 2, 3 |
| 55, 56, 57 | Jump to cue 1, 2, 3 |

Unofficial, and not made by teenage engineering. The font is
[Familjen Grotesk](https://github.com/Familjen-Sthlm/Familjen-Grotesk), under the
[SIL Open Font License](fonts/OFL.txt).
