# Icon Files

## Status
Icon files (icon16.png, icon48.png, icon128.png) are currently missing.

## Generated SVG
A vector SVG icon (icon.svg) has been created with a media downloader theme.

## How to Generate PNG Icons

### Option 1: Using ImageMagick
```bash
# Convert the SVG to PNG files
convert icon.svg -resize 16x16 icons/icon16.png
convert icon.svg -resize 48x48 icons/icon48.png
convert icon.svg -resize 128x128 icons/icon128.png
```

### Option 2: Using Online Tools
1. Go to an online SVG to PNG converter
2. Upload `icon.svg`
3. Download and resize to 16x16, 48x48, and 128x128 pixels
4. Save as icon16.png, icon48.png, icon128.png respectively

### Option 3: Using GIMP/Inkscape
1. Open icon.svg in your vector graphics editor
2. Export each size (16x16, 48x48, 128x128)
3. Save as PNG files

## Temporary Usage
For development purposes, you can comment out the icon references in manifest.json or use the extension without custom icons. The browser will supply default icons.