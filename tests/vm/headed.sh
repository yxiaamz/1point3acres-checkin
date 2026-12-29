#!/usr/bin/env bash
# Run on a Debian 13 x86_64 development host with Playwright Python 3.12,
# Node, Chrome shared libraries, curl, xz and unzip. The guest is offline.
set -eu
source_test="$(dirname "$(realpath "$0")")/../isolated-mv3/run.py"
work=$(mktemp -d)
echo "VM workspace: $work"
cd "$work"
sed -e 's/timeout=180000,args=/headless=False, timeout=180000,args=/' -e '/^    page = browser.new_page()/a\    print("Window", page.evaluate("[outerWidth,outerHeight,screen.width,screen.height]"))' "$source_test" >run.py
echo >>run.py
grep -q 'headless=False' run.py
cat > setup.sh <<'END_FILE'
set -eu
mkdir -p lists/partial debs/partial tools
echo 'deb https://deb.debian.org/debian trixie main' > debian.list
touch status
apt_local() {
 /usr/bin/apt-get -o Dir::Etc::sourcelist="$PWD/debian.list" -o Dir::Etc::sourceparts=- -o Dir::State::lists="$PWD/lists" -o Dir::State::status="$PWD/status" -o Dir::Cache::archives="$PWD/debs" -o Acquire::Languages=none "$@"
}
apt_local update
apt_local --download-only --no-install-recommends -y install qemu-system-x86 busybox-static cpio linux-image-cloud-amd64 xvfb xkb-data x11-xkb-utils fonts-wqy-zenhei
for f in debs/*.deb; do dpkg-deb -x "$f" tools; done
curl -fsSL --retry 2 https://storage.googleapis.com/chrome-for-testing-public/151.0.7922.34/linux64/chrome-linux64.zip -o chrome.zip
unzip -qo chrome.zip
END_FILE
cat > build.sh <<'END_FILE'
set -eu
mkdir -p root/{bin,dev,proc,sys,tmp,run,etc,lib64,usr/lib,root,chrome,usr/bin,usr/share,var/lib/xkb,var/cache/fontconfig}
cp tools/usr/bin/busybox root/bin/
cp -r chrome-linux64/. root/chrome/
py=$(python3 -c 'import sys;print(sys.base_prefix)')
mkdir -p root/python/{bin,lib/python3.12/site-packages}
cp -L "$py/bin/python3.12" root/python/bin/
cp -L "$py"/lib/libpython3.12.so* root/python/lib/
tar -C "$py/lib" --exclude='python3.12/site-packages' -cf - python3.12 | tar -C root/python/lib -xf -
cp -r "$py"/lib/python3.12/site-packages/{playwright,greenlet,pyee,typing_extensions.py} root/python/lib/python3.12/site-packages/
cp --remove-destination -L "$(which node)" root/python/lib/python3.12/site-packages/playwright/driver/node
ldd root/chrome/chrome root/chrome/chrome_crashpad_handler root/python/bin/python3.12 root/python/lib/python3.12/site-packages/playwright/driver/node root/python/lib/python3.12/lib-dynload/*.so root/python/lib/python3.12/site-packages/greenlet/*.so | awk '/=> \// {print $3}' | sort -u | xargs -r cp -L -t root/usr/lib/
cp -L /lib64/ld-linux-x86-64.so.2 root/lib64/
cp -L /usr/lib/x86_64-linux-gnu/lib{nssckbi.so,softokn3.so,sqlite3.so.0,freebl3.so,freeblpriv3.so,nssutil3.so} root/usr/lib/
cp tools/usr/bin/{Xvfb,xkbcomp} root/usr/bin/
cp -r tools/usr/share/{X11,fonts} root/usr/share/
cp -r /etc/fonts root/etc/
cp -r /usr/share/fontconfig root/usr/share/
LD_LIBRARY_PATH=$PWD/tools/usr/lib/x86_64-linux-gnu ldd root/usr/bin/* | awk '/=> \// {print $3}' | sort -u | xargs -r cp -Ln -t root/usr/lib/
echo 'root:x:0:0:root:/root:/bin/sh' > root/etc/passwd
echo '127.0.0.1 localhost' > root/etc/hosts
END_FILE
cat > init <<'END_FILE'
#!/bin/busybox sh
/bin/busybox --install -s /bin
export PATH=/bin:/usr/bin HOME=/root LD_LIBRARY_PATH=/usr/lib:/python/lib PYTHONHOME=/python LAB_FULL_BROWSER=/chrome/chrome DISPLAY=:99
mount -t proc proc /proc
mount -t sysfs sysfs /sys
mount -t devtmpfs devtmpfs /dev
mkdir /dev/shm
mount -t tmpfs tmpfs /dev/shm
ip link set lo up
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp &
sleep 2
echo START
/python/bin/python3.12 -u /run.py
echo TEST_EXIT=$?
poweroff -f
END_FILE
cat > launch.sh <<'END_FILE'
set -eu
cp init run.py root/
chmod +x root/init
(cd root; find . | ../tools/usr/bin/cpio -o -H newc --owner=0:0 > ../ramfs)
LD_LIBRARY_PATH=$PWD/tools/usr/lib/x86_64-linux-gnu timeout 450 tools/usr/bin/qemu-system-x86_64 -L tools/usr/share/qemu -bios tools/usr/share/seabios/bios-256k.bin -nodefaults -nic none -display none -serial stdio -m 2800 -smp 2 -cpu max -kernel tools/boot/vmlinuz-* -initrd ramfs -append 'console=ttyS0 rootfstype=ramfs quiet panic=-1' -no-reboot >boot.log 2>&1
grep -q '^TEST_EXIT=0' boot.log
END_FILE
bash setup.sh
bash build.sh
bash launch.sh || { tail -30 boot.log; exit 1; }
tail -16 boot.log
