.PHONY: kepos-mobile kepos-mobile-test kepos-android kepos-android-install kepos-ios-project kepos-ios kepos-iphone kepos-ios-run

kepos-mobile: kepos-android kepos-ios

kepos-mobile-test:
	@python3 -m unittest discover -s mobile/tests
	@node --test mobile/tests/ekza-session.test.mjs

.PHONY: kepos-android-quick kepos-android-quick-install
.PHONY: kepos-android-ekza kepos-android-ekza-install

kepos-android kepos-android-install kepos-android-quick kepos-android-quick-install kepos-android-ekza kepos-android-ekza-install:
	@python3 mobile/configure.py $(patsubst kepos-%,%,$(patsubst %-install,%,$@))
	@sh mobile/android-build.sh $(if $(filter %-install,$@),install,build) $(if $(findstring -ekza,$@),personal,debug)

kepos-ios-project:
	@python3 mobile/configure.py ios
	@cd mobile/ios && xcodegen generate

kepos-ios: kepos-ios-project
	@cd mobile/ios && xcodebuild -quiet -project Kepos.xcodeproj -scheme Kepos \
	  -configuration Debug -destination 'generic/platform=iOS Simulator' -derivedDataPath build build
	@echo "Simulator: mobile/ios/build/Build/Products/Debug-iphonesimulator/Kepos.app"

kepos-ios-run: kepos-ios
	@xcrun simctl install booted mobile/ios/build/Build/Products/Debug-iphonesimulator/Kepos.app
	@xcrun simctl launch booted dev.kepos.mobile

kepos-iphone: kepos-ios-project
	@open mobile/ios/Kepos.xcodeproj

.PHONY: kepos-ipa
kepos-ipa: kepos-ios-project
	@test -n "$(TEAM_ID)" || { echo 'Select your team in Xcode or supply TEAM_ID for an existing signing profile.'; exit 1; }
	@cd mobile/ios && xcodebuild -quiet -project Kepos.xcodeproj -scheme Kepos \
	  -configuration Release -destination 'generic/platform=iOS' -derivedDataPath build \
	  DEVELOPMENT_TEAM="$(TEAM_ID)" build
	@cd mobile/ios/build && python3 ../package.py
