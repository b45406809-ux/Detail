import { isProfileNameValid } from '../../utils/profileName';
import type { JobChecklist, TransportMode } from '../../types';
import { appAlert } from '@/components/AppDialog';
import { callFunction } from '../../services/functions';
import { mapPoint } from '@/utils/mapPoint';
// Booking wizard — branches into a House or Car cleaning checklist, matching
// the "Book House Cleaning" / "Book Car Cleaning" step-by-step flows.
import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
  Linking,
  Modal,

  Image,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import * as Location from 'expo-location';
import * as ImagePicker from 'expo-image-picker';
import * as ExpoCamera from 'expo-camera';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import DateTimePicker from '@react-native-community/datetimepicker';
import {
  ArrowLeft,
  MapPin,
  Clock,
  Camera,
  X,
  Home as HomeIcon,
  Car,
  CalendarDays,
  DollarSign,
  Sparkles,
  Check,
} from 'lucide-react-native';
import { useAuth } from '../../context/AuthContext';
import { db, addDoc, collection, serverTimestamp, Timestamp } from '../../services/supabase';
import { uploadJobPhoto } from '../../services/storage';
import { Mapbox, IS_MAPBOX_AVAILABLE, MAPBOX_ACCESS_TOKEN } from '../../services/mapbox';
import { buildAddressSuggestionUrl } from '../../services/geocoding';
import { recordMapboxUsage } from '../../services/usageMetrics';
import { JobStatus, ServiceCategory, HouseChecklist, CarChecklist } from '../../types';
import * as Catalog from '../../constants/services';

// A posted job stays open to new bids for 30 minutes — see offers.tsx for
// the countdown UI and the increase-budget/cancel actions available while
// it's running.
const BIDDING_WINDOW_MS = 30 * 60 * 1000;
const MIN_CUSTOM_BOOKING_LEAD_MS = 30 * 60 * 1000;
const MAX_CUSTOM_BOOKING_HORIZON_MS = 180 * 24 * 60 * 60 * 1000;

/** Derive a concrete Date for every schedule preset so every job — not just
 * CUSTOM ones — has one queryable scheduledDateTime for the reminder system. */
function resolveScheduledDate(
  preference: (typeof Catalog.TIME_OPTIONS)[number]['id'],
  customDate: Date | null
): Date {
  const now = new Date();
  if (preference === 'CUSTOM' && customDate) return customDate;
  if (preference === 'TOMORROW') {
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    return tomorrow;
  }
  return now; // ASAP / TODAY
}

// No timing step: every booking is ASAP. Separate date/time choices caused confusion in chat about when the job is.
const STEPS = ['CATEGORY', 'CHECKLIST', 'DETAILS', 'LOCATION', 'BUDGET'] as const;
type Step = (typeof STEPS)[number];

function toggleItem(list: string[], item: string) {
  return list.includes(item) ? list.filter((i) => i !== item) : [...list, item];
}

export default function CreateBookingScreen() {
  const { category: preselectedCategory, mapLat, mapLng, cleanerId: directCleanerId, cleanerName: directCleanerName } = useLocalSearchParams<{
    category?: ServiceCategory;
    /** Set when the customer tapped a specific cleaner: the request goes only to them. */
    cleanerId?: string;
    cleanerName?: string;
    mapLat?: string;
    mapLng?: string;
  }>();
  const { user, profile } = useAuth();

  // Keep shortcut-selected categories, but show the category/mode step so
  // House and Car shortcuts still expose the Book Now choice.
  const [stepIndex, setStepIndex] = useState(0);
  const [category, setCategory] = useState<ServiceCategory | null>(preselectedCategory ?? null);

  const specialty = category === 'CARPET' || category === 'LAUNDRY';
  const [specialtyEnabled, setSpecialtyEnabled] = useState(false);
  const [serviceId, setServiceId] = useState('');
  const [selections, setSelections] = useState<Record<string, string[]>>({});
  const [choices, setChoices] = useState<Record<string, string>>({});
  const setGroup = (key: string, value: string[]) => setSelections((prev) => ({ ...prev, [key]: value }));
  const toggleGroup = (key: string, value: string) => setSelections((prev) => ({ ...prev, [key]: toggleItem(prev[key] ?? [], value) }));
  const setChoice = (key: string, value: string) => setChoices((prev) => ({ ...prev, [key]: value }));
  const resetDetails = () => { setSelections({}); setChoices({}); };

  const [description, setDescription] = useState('');
  const [photoUris, setPhotoUris] = useState<string[]>([]);
  const [isUploadingPhoto, setIsUploadingPhoto] = useState(false);
  const [showCamera, setShowCamera] = useState(false);
  const [cameraReady, setCameraReady] = useState(false);
  const [takingPhoto, setTakingPhoto] = useState(false);
  const cameraRef = React.useRef<React.ElementRef<typeof ExpoCamera.CameraView>>(null);

  const [address, setAddress] = useState('');
  const [coordinates, setCoordinates] = useState<{ lat: number; lng: number } | null>(null);
  const [carServiceMode, setCarServiceMode] = useState<'MOBILE'|'VISIT_WASH'>('MOBILE');
  // Car-wash visit: the customer says when they will get there; the wash accepts that time.
  const [washArrivalMinutes, setWashArrivalMinutes] = useState(30);
  const [washSites, setWashSites] = useState<{id:string;cleanerId:string;name:string;address:string;lat:number;lng:number}[]>([]);
  const [selectedWashSiteId, setSelectedWashSiteId] = useState('');
  const [loadingWashSites, setLoadingWashSites] = useState(false);
  const [searchProximity, setSearchProximity] = useState<{ latitude: number; longitude: number } | null>(() => {
    if (!mapLat || !mapLng) return null;
    const latitude = Number(mapLat), longitude = Number(mapLng);
    return Number.isFinite(latitude) && Math.abs(latitude) <= 90 && Number.isFinite(longitude) && Math.abs(longitude) <= 180
      ? { latitude, longitude }
      : null;
  });
  const [isFetchingLocation, setIsFetchingLocation] = useState(false);
  const [showMapPicker, setShowMapPicker] = useState(false);
  const [gpsAccuracy, setGpsAccuracy] = useState<number | null>(null);
  const locationSelection = React.useRef(0);
  const bookingMapCamera = React.useRef<React.ElementRef<typeof Mapbox.Camera>>(null);
  const [showWashMap, setShowWashMap] = useState(false);
  const [addressSuggestions, setAddressSuggestions] = useState<{ id: string; label: string; lat: number; lng: number }[]>([]);
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const permission = await Location.getForegroundPermissionsAsync();
        if (!permission.granted) return;
        const lastKnown = await Location.getLastKnownPositionAsync({ maxAge: 120_000 });
        if (active && lastKnown) {
          setSearchProximity(current => current ?? { latitude: lastKnown.coords.latitude, longitude: lastKnown.coords.longitude });
        }
      } catch { /* Global address search remains available when device location is unavailable. */ }
    })();
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (!MAPBOX_ACCESS_TOKEN || coordinates || address.trim().length < 3) { setAddressSuggestions([]); return; }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const url = buildAddressSuggestionUrl(address, MAPBOX_ACCESS_TOKEN, searchProximity);
      recordMapboxUsage('geocoding');
      fetch(url, { signal: controller.signal }).then(response => {
        if (!response.ok) throw new Error('Address search unavailable');
        return response.json();
      }).then(data => setAddressSuggestions((data.features ?? []).filter((item: any) => Array.isArray(item.center) && item.center.length >= 2).map((item: any) => ({ id: String(item.id), label: String(item.place_name), lng: Number(item.center[0]), lat: Number(item.center[1]) })).filter((item: any) => Number.isFinite(item.lat) && Number.isFinite(item.lng))))
        .catch(error => { if (error?.name !== 'AbortError') setAddressSuggestions([]); });
    }, 400);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [address, coordinates, searchProximity]);

  const selectMapLocation = async (longitude: number, latitude: number, accuracy: number | null = null) => {
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return;
    const selection = ++locationSelection.current;
    setCoordinates({ lat: latitude, lng: longitude });
    setSearchProximity({ latitude, longitude });
    setGpsAccuracy(accuracy);
    setAddressSuggestions([]);
    setAddress(`${latitude.toFixed(5)}, ${longitude.toFixed(5)}`);
    try {
      const [place] = await Location.reverseGeocodeAsync({ latitude, longitude });
      const label = place && [place.streetNumber, place.street, place.city, place.region].filter(Boolean).join(', ');
      if (label && selection === locationSelection.current) setAddress(label);
    } catch { /* Coordinates remain valid even without a street address. */ }
  };

  const editBookingAddress = (value: string) => {
    locationSelection.current += 1;
    setAddress(value);
    setCoordinates(null);
    setGpsAccuracy(null);
  };

  const selectAddressSuggestion = (item: { label: string; lat: number; lng: number }) => {
    locationSelection.current += 1;
    setAddress(item.label);
    setCoordinates({ lat: item.lat, lng: item.lng });
    setSearchProximity({ latitude: item.lat, longitude: item.lng });
    setGpsAccuracy(null);
    setAddressSuggestions([]);
    bookingMapCamera.current?.setCamera({ centerCoordinate: [item.lng, item.lat], zoomLevel: 17 });
  };

  const [timePreference, setTimePreference] = useState<(typeof Catalog.TIME_OPTIONS)[number]['id']>('ASAP');
  const [customDateTime, setCustomDateTime] = useState<Date | null>(null);
  const [pickerMode, setPickerMode] = useState<'date' | 'time' | null>(null);
  const [budgetOption, setBudgetOption] = useState<'NOT_SURE' | 'FIXED'>('NOT_SURE');
  const [budget, setBudget] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [bookingMode, setBookingMode] = useState<'SCHEDULED'|'INSTANT'>('SCHEDULED');
  const [instantBookingEnabled, setInstantBookingEnabled] = useState(false);
  const [bookingEnabled, setBookingEnabled] = useState(false);
  const [bookingConfigStatus, setBookingConfigStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [suppliesRequired, setSuppliesRequired] = useState(false);
  const suppliesFee = 0;

  useEffect(() => {
    callFunction<{}, {suppliesFeeUsd?:number;bookingEnabled?:boolean;instantBookingEnabled?:boolean;specialtyServicesEnabled?:boolean}>('getBetaConfig',{}).then(value=>{
      setSpecialtyEnabled(value.specialtyServicesEnabled===true);
      setBookingEnabled(value.bookingEnabled===true);
      setInstantBookingEnabled(value.instantBookingEnabled===true);
      setBookingConfigStatus('ready');
    }).catch(()=>setBookingConfigStatus('error'));
  },[]);

  const step = STEPS[stepIndex];

  useEffect(() => {
    if (step !== 'LOCATION' || category !== 'CAR' || carServiceMode !== 'VISIT_WASH') return;
    let active=true;const center=coordinates??(searchProximity?{lat:searchProximity.latitude,lng:searchProximity.longitude}:null);
    if(!center){setWashSites([]);return;}
    setLoadingWashSites(true);
    callFunction<{lat:number;lng:number},{sites:typeof washSites}>('listCarWashSites',{lat:center.lat,lng:center.lng})
      .then(result=>{if(active){setWashSites(result.sites);if(!result.sites.some(site=>site.id===selectedWashSiteId))setSelectedWashSiteId('');}})
      .catch(()=>{if(active)setWashSites([]);}).finally(()=>{if(active)setLoadingWashSites(false);});
    return()=>{active=false;};
  },[step,category,carServiceMode,coordinates?.lat,coordinates?.lng,searchProximity?.latitude,searchProximity?.longitude]);

  useEffect(() => {
    if (preselectedCategory) setCategory(preselectedCategory);
  }, [preselectedCategory]);

  const useCurrentLocation = async () => {
    const selection = ++locationSelection.current;
    setIsFetchingLocation(true);
    try {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (!permission.granted) {
        appAlert('Location permission needed', 'Allow location access to find your address, or enter it manually.', [{ text: 'Not now', style: 'cancel' }, ...(!permission.canAskAgain ? [{ text: 'Open settings', onPress: () => void Linking.openSettings() }] : [])]);
        return;
      }
      const position = await Promise.race([
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Location timed out')), 20000)),
      ]);
      if (selection !== locationSelection.current) return;
      const { coords } = position;
      if (category !== 'CAR' || carServiceMode !== 'VISIT_WASH') {
        setShowMapPicker(true);
        bookingMapCamera.current?.setCamera({ centerCoordinate: [coords.longitude, coords.latitude], zoomLevel: 17 });
      }
      void selectMapLocation(coords.longitude, coords.latitude, coords.accuracy);
    } catch {
      if (selection === locationSelection.current) {
        appAlert('Location unavailable', 'Check that location services are enabled and try again, or choose the job location on the map.');
      }
    } finally {
      setIsFetchingLocation(false);
    }
  };

  const pickPhoto = async (fromCamera: boolean) => {
    if (photoUris.length >= 6) {
      appAlert('Limit reached', 'You can add up to 6 photos.');
      return;
    }
    try {
    const permission = fromCamera
      ? await ExpoCamera.Camera.requestCameraPermissionsAsync()
      : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      appAlert('Permission needed', 'Allow access to add photos.', [{ text: 'Not now', style: 'cancel' }, ...(!permission.canAskAgain ? [{ text: 'Open settings', onPress: () => void Linking.openSettings() }] : [])]);
      return;
    }
    if(fromCamera){setCameraReady(false);setShowCamera(true);return;}
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images'], quality: 0.7, allowsMultipleSelection: false });
    if (result.canceled || !result.assets?.[0]) return;

    setIsUploadingPhoto(true);
    try {
      const url = await uploadJobPhoto(result.assets[0].uri);
      setPhotoUris((prev) => [...prev, url]);
    } catch {
      appAlert('Upload failed', 'Could not upload that photo. Please try again.');
    } finally {
      setIsUploadingPhoto(false);
    }
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'unknown';
      console.warn('[booking photo] picker failed:', code);
      appAlert('Photo unavailable', fromCamera ? 'The camera could not be opened. Check camera access in settings, or choose a photo from your library.' : 'The photo library could not be opened. Check access in settings and try again.', fromCamera ? [
        { text: 'Choose from library', onPress: () => { void pickPhoto(false); } },
        { text: 'Open settings', onPress: () => void Linking.openSettings() },
        { text: 'OK', style: 'cancel' },
      ] : undefined);
    }
  };

  const captureBookingPhoto=async()=>{
    if(!cameraReady||takingPhoto||!cameraRef.current)return;
    setTakingPhoto(true);
    try{
      const photo=await cameraRef.current.takePictureAsync({quality:0.7,skipProcessing:false});
      setShowCamera(false);
      if(!photo?.uri)return;
      setIsUploadingPhoto(true);
      try{const url=await uploadJobPhoto(photo.uri);setPhotoUris(prev=>[...prev,url]);}
      catch{appAlert('Upload failed','Could not upload that photo. Please try again.');}
      finally{setIsUploadingPhoto(false);}
    }catch(error){const code=typeof error==='object'&&error!==null&&'code'in error?String(error.code):'unknown';console.warn('[booking camera] capture failed:',code);setShowCamera(false);appAlert('Camera unavailable','Detail could not capture a photo. Check that camera access is enabled and close other apps using the camera, or choose a photo from your library.');}
    finally{setTakingPhoto(false);}
  };

  const removePhoto = (url: string) => setPhotoUris((prev) => prev.filter((p) => p !== url));

  const goBack = () => {
    if (stepIndex === 0) {
      if (router.canGoBack()) router.back();
      else router.replace('/home');
      return;
    }
    setStepIndex((i) => Math.max(0, i - 1));
  };
  const goNext = () => setStepIndex((i) => Math.min(i + 1, STEPS.length - 1));

  const canProceed = (): boolean => {
    switch (step) {
      case 'CATEGORY':
        return !!category;
      case 'CHECKLIST':
        if (!serviceId || !category) return false;
        if (specialty) {
          const quantity = Number(choices.quantity);
          return Number.isInteger(quantity) && quantity >= 1 && quantity <= 100 && !!choices.transport
            && (category === 'LAUNDRY' ? Boolean(selections.tasks?.length) : !!choices.itemType && !!choices.size && !!choices.condition);
        }
        if (category === 'HOUSE') {
          if (serviceId === 'SPECIFIC_ROOM') return !!choices.areaSize && ((selections.rooms?.length ?? 0) > 0 || (selections.parts?.length ?? 0) > 0);
          return !!choices.propertyType && !!choices.propertySize && !!choices.bedrooms && !!choices.bathrooms && !!choices.condition;
        }
        return !!choices.vehicleType && !!choices.vehicleSize && !!choices.condition && (serviceId === 'EXTERIOR_WASH' || !!choices.seats) && (serviceId !== 'DEEP_DETAIL' || !!choices.exteriorCondition);
      case 'DETAILS':
        return true;
      case 'LOCATION':
        return category==='CAR'&&carServiceMode==='VISIT_WASH' ? !!selectedWashSiteId : !!address || !!coordinates;
      case 'BUDGET':
        return bookingMode==='INSTANT' || budgetOption === 'NOT_SURE' || (!!budget && Number(budget) > 0);
      default:
        return true;
    }
  };

  const serviceLabel = () => {
    const packages = category ? Catalog.SERVICE_PACKAGES[category] : [];
    return packages.find((item) => item.id === serviceId)?.label ?? 'Cleaning';
  };

  const handleSubmit = async () => {
    if (bookingConfigStatus === 'loading') {
      appAlert('Checking booking availability', 'Please wait while Detail checks whether bookings are open in your area.');
      return;
    }
    if (bookingConfigStatus === 'error') {
      appAlert('Could not check booking availability', 'Check your internet connection and try again. Your request has not been submitted.');
      return;
    }
    if(!bookingEnabled){
      appAlert('Bookings are not open in your area yet','Your booking details have not been submitted. Check back for availability in your area.');
      return;
    }
    if (!user || !category) return;
    if (!isProfileNameValid(profile?.displayName ?? '')) {
      appAlert('Confirm your name', 'Enter the name you use in real life before booking.', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Edit name', onPress: () => router.push('/(auth)/create-profile?edit=name') },
      ]);
      return;
    }
    setIsSubmitting(true);
    try {
      const checklist: JobChecklist = specialty
        ? { category, quantity: Number(choices.quantity), tasks: selections.tasks ?? [],
            transport: choices.transport as TransportMode, itemType: choices.itemType, size: choices.size, condition: choices.condition }
        : category === 'HOUSE'
        ? { category: 'HOUSE', packageId: serviceId, selections, choices, areas: selections.areas ?? [], cleaningTypes: [serviceId], condition: choices.condition as HouseChecklist['condition'], addOns: selections.additions ?? [] }
        : { category: 'CAR', packageId: serviceId, selections, choices, vehicleType: choices.vehicleType, cleaningTypes: [serviceId], condition: choices.condition as CarChecklist['condition'], exteriorServices: selections.exterior ?? [], interiorServices: selections.interior ?? [], deepServices: selections.deep ?? [] };

      const scheduledDateTime = bookingMode==='INSTANT' ? null : resolveScheduledDate(timePreference, customDateTime);
      if (bookingMode==='SCHEDULED' && timePreference==='CUSTOM' && (!customDateTime || customDateTime.getTime() < Date.now()+MIN_CUSTOM_BOOKING_LEAD_MS || customDateTime.getTime() > Date.now()+MAX_CUSTOM_BOOKING_HORIZON_MS)) {
        appAlert('Choose a valid time', 'Custom bookings must be at least 30 minutes from now and within the next 180 days.');
        setIsSubmitting(false);
        return;
      }
      const now = Date.now();
      const finalBudget = budgetOption === 'NOT_SURE' ? 0 : Number(budget);
      const selectedWashSite=washSites.find(site=>site.id===selectedWashSiteId);
      const visitWash=category==='CAR'&&carServiceMode==='VISIT_WASH';
      if(visitWash&&!selectedWashSite){appAlert('Choose a car wash','Select an available published car wash before continuing.');return;}
      let resolvedCoordinates = coordinates;
      if (!visitWash&&!resolvedCoordinates && address.trim()) {
        try {
          const [match] = await Location.geocodeAsync(address.trim());
          if (match) resolvedCoordinates = { lat: match.latitude, lng: match.longitude };
        } catch {
          // The server requires a map pin so matching and dispatch never use a
          // fabricated 0,0 coordinate. Ask the customer to resolve the address.
        }
      }
      if (!visitWash&&(!resolvedCoordinates || !Number.isFinite(resolvedCoordinates.lat) || !Number.isFinite(resolvedCoordinates.lng)
        || Math.abs(resolvedCoordinates.lat) > 90 || Math.abs(resolvedCoordinates.lng) > 180
        || (resolvedCoordinates.lat === 0 && resolvedCoordinates.lng === 0))) {
        appAlert('Confirm the job location', 'We could not map that address. Use your current location or enter a more specific address before continuing.');
        return;
      }

      const intent = { category, serviceId, bookingMode, suppliesRequired, selections, choices, description, photoUris, address: address.trim(), coordinates: resolvedCoordinates, timePreference, scheduledDateTime: timePreference === 'CUSTOM' ? scheduledDateTime?.toISOString() ?? null : timePreference, finalBudget };
      const serviceLocation=visitWash&&selectedWashSite
        ? {lat:selectedWashSite.lat,lng:selectedWashSite.lng,address:selectedWashSite.address}
        : {lat:resolvedCoordinates!.lat,lng:resolvedCoordinates!.lng,address:address.trim()};
      const bookingIntent={...intent,serviceMode:category==='CAR'?carServiceMode:'MOBILE',washSiteId:selectedWashSite?.id??null,serviceLocation};
      const signature = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, JSON.stringify(bookingIntent));
      const storageKey = `detail:booking-intent:${user.uid}:${signature}`;
      let idempotencyKey = '';
      try { idempotencyKey = (await AsyncStorage.getItem(storageKey)) ?? ''; } catch { /* create a fresh operation key */ }
      if (!idempotencyKey) {
        idempotencyKey = Crypto.randomUUID();
        await AsyncStorage.setItem(storageKey, idempotencyKey);
      }
      const result = await callFunction<any, { jobId: string }>('createBooking', { idempotencyKey, booking: {
        customerId: user.uid,
        customerName: profile?.displayName,
        customerPhoto: profile?.photoURL ?? '',
        category,
        serviceMode: category==='CAR'?carServiceMode:'MOBILE',
        washSiteId: selectedWashSite?.id,
        customerArrivalMinutes: category==='CAR'&&carServiceMode==='VISIT_WASH'?washArrivalMinutes:undefined,
        serviceId,
        bookingMode,
        suppliesRequired,
        serviceType: serviceLabel(),
        checklist,
        description,
        location: serviceLocation,
        scheduledTime: timePreference,
        timePreference,
        scheduledDateTime: scheduledDateTime ? Timestamp.fromDate(scheduledDateTime) : null,
        status: JobStatus.PENDING,
        // Only pricing strategy left is client-vetted bidding — the field
        // stays on the doc for forward-compatibility, just not user-chosen.
        pricingStrategy: 'RECEIVE_BIDS',
        budget: finalBudget,
        // Jobs stay open to new bids for 30 minutes; the customer can
        // increase the budget (which extends this window) or cancel any
        // time while it's running — see offers.tsx.
        biddingExpiresAt: Timestamp.fromMillis(now + BIDDING_WINDOW_MS),
        reminderSent: false,
        photos: photoUris,
        ...(directCleanerId ? { preferredCleanerId: directCleanerId } : {}),
        createdAt: serverTimestamp(),
      } });
      await AsyncStorage.removeItem(storageKey);
      if(bookingMode==='INSTANT')router.replace({pathname:'/tracking/[jobId]',params:{jobId:result.jobId}});
      else router.replace({ pathname: '/booking/offers', params: { jobId: result.jobId } });
    } catch (err) {
      appAlert('Could not post booking', err instanceof Error ? err.message : 'Check your connection and try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <SafeAreaView className="flex-1 bg-surface">
      <Modal visible={showCamera} animationType="slide" onRequestClose={()=>setShowCamera(false)}>
        <View className="flex-1 bg-black"><ExpoCamera.CameraView ref={cameraRef} style={{flex:1}} facing="back" onCameraReady={()=>setCameraReady(true)} onMountError={()=>{setCameraReady(false);appAlert('Camera unavailable','The camera could not start. Close other apps using the camera, check permissions, or choose a photo from your library.');setShowCamera(false);}} />
          <View className="absolute top-14 left-5 right-5 flex-row justify-between"><TouchableOpacity onPress={()=>setShowCamera(false)} className="h-11 w-11 rounded-full bg-black/50 items-center justify-center"><X size={22} color="white"/></TouchableOpacity><Text className="font-display font-black text-white mt-3">Booking photo</Text><View className="w-11"/></View>
          <View className="absolute bottom-12 left-0 right-0 items-center"><TouchableOpacity accessibilityRole="button" accessibilityLabel="Take booking photo" disabled={!cameraReady||takingPhoto} onPress={()=>void captureBookingPhoto()} className={`h-20 w-20 rounded-full border-4 border-white items-center justify-center ${cameraReady?'bg-white/20':'bg-white/5'}`}>{takingPhoto?<ActivityIndicator color="white"/>:<View className="h-14 w-14 rounded-full bg-surface"/>}</TouchableOpacity><Text className="font-sans text-white mt-3">{cameraReady?'Tap to take photo':'Starting camera…'}</Text></View>
        </View>
      </Modal>
      <KeyboardAvoidingView className="flex-1" behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <View className="flex-row items-center gap-3 px-5 pt-4 pb-2">
          <TouchableOpacity onPress={goBack} className="w-10 h-10 bg-ink/5 rounded-2xl items-center justify-center">
            <ArrowLeft size={18} color="#150256" />
          </TouchableOpacity>
          <View className="flex-1">
            <Text className="text-base font-sans-bold text-ink">
              {step === 'CATEGORY' ? 'Book a cleaner' : `Book ${category === 'CAR' ? 'Car' : category === 'CARPET' ? 'Carpet' : category === 'LAUNDRY' ? 'Laundry' : 'House'}${category === 'LAUNDRY' ? '' : ' Cleaning'}`}
            </Text>
            <Text className="font-sans text-xs text-ink/50">
              {directCleanerId ? `Request to ${directCleanerName || 'your cleaner'} · ` : ''}Step {stepIndex + 1} of {STEPS.length}
            </Text>
          </View>
        </View>

        <View className="flex-row gap-1.5 px-5 py-3">
          {STEPS.map((s, i) => (
            <View key={s} className={`h-1 flex-1 rounded-full ${stepIndex >= i ? 'bg-accent' : 'bg-ink/10'}`} />
          ))}
        </View>

        <ScrollView contentContainerClassName="px-5 pt-4 pb-10" keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
          {step === 'CATEGORY' && (
            <View>
              <Text className="text-2xl font-display font-black text-ink mb-1">What do you need cleaned?</Text>
              <Text className="font-sans text-sm text-ink/50 font-medium mb-6">Choose a service to get started</Text>
              <View className="gap-3">
                {(
                  [
                    { id: 'HOUSE' as const, label: 'House Cleaning', desc: 'Homes, apartments & offices', icon: HomeIcon },
                    { id: 'CAR' as const, label: 'Car Cleaning', desc: 'Interior, exterior & full detail', icon: Car },
                    ...(specialtyEnabled ? [
                      { id: 'LAUNDRY' as const, label: 'Laundry', desc: 'Washing, drying, folding and ironing', icon: HomeIcon },
                      { id: 'CARPET' as const, label: 'Carpet Cleaning', desc: 'Fitted carpets and removable rugs', icon: HomeIcon },
                    ] : []),
                  ]
                ).map(({ id, label, desc, icon: Icon }) => (
                  <TouchableOpacity
                    key={id}
                    onPress={() => { setCategory(id); setServiceId(id === 'LAUNDRY' || id === 'CARPET' ? id : ''); resetDetails(); if (id === 'LAUNDRY' || id === 'CARPET') setBookingMode('SCHEDULED'); }}
                    activeOpacity={0.85}
                    className={`flex-row items-center gap-4 p-5 rounded-3xl border-2 ${
                      category === id ? 'border-accent bg-surface' : 'border-transparent bg-ink/5'
                    }`}
                  >
                    <View className={`w-14 h-14 rounded-2xl items-center justify-center ${category === id ? 'bg-accent' : 'bg-surface border border-ink/10'}`}>
                      <Icon size={26} color={category === id ? '#fff' : '#150256'} />
                    </View>
                    <View className="flex-1">
                      <Text className="text-base font-sans-bold text-ink">{label}</Text>
                      <Text className="font-sans text-xs text-ink/50 font-medium mt-0.5">{desc}</Text>
                    </View>
                    {category === id && <View className="w-6 h-6 rounded-full bg-accent items-center justify-center"><Check size={14} color="#fff" /></View>}
                  </TouchableOpacity>
                ))}
              </View>
              {instantBookingEnabled && !specialty && !directCleanerId && <TouchableOpacity onPress={() => setBookingMode(bookingMode === 'INSTANT' ? 'SCHEDULED' : 'INSTANT')} className="p-4 rounded-2xl border-2 border-accent mt-6"><Text className="font-sans-bold text-ink">{bookingMode === 'INSTANT' ? 'Book now selected' : 'Book now'}</Text><Text className="font-sans text-xs text-ink/50 mt-1">Find an available nearby cleaner at the listed starting price.</Text></TouchableOpacity>}
            </View>
          )}

          {step === 'CHECKLIST' && category && (
            specialty ? <View className="gap-3">
              <Text className="font-display text-ink">{category === 'LAUNDRY' ? 'Number of loads' : 'Number of carpets or rugs'}</Text>
              <TextInput accessibilityLabel="Quantity" placeholder="1" keyboardType="number-pad" value={choices.quantity ?? ''}
                onChangeText={value => setChoice('quantity', value)} className="rounded-xl border border-ink/15 p-3 text-ink" />
              {category === 'LAUNDRY' ? <MultiSelectGroup title="Tasks" options={['Wash','Dry','Fold','Iron']} selected={selections.tasks ?? []} onToggle={value => toggleGroup('tasks',value)} onSelectAll={values => setGroup('tasks',values)} /> :
                <>
                  {Object.entries({itemType:['Fitted carpet','Removable rug'],size:['Small','Medium','Large'],condition:['Light','Normal','Heavy']}).map(([field,values]) =>
                    <View key={field} className="flex-row flex-wrap gap-2">{values.map(value =>
                      <TouchableOpacity key={value} accessibilityRole="button" accessibilityState={{selected:choices[field]===value}}
                        className={`p-3 rounded-xl ${choices[field]===value ? 'bg-accent' : 'bg-surface-muted'}`}
                        onPress={() => {setChoice(field,value); if(value==='Fitted carpet')setChoice('transport','ON_SITE');}}>
                        <Text className={choices[field]===value ? 'text-white' : 'text-ink'}>{value}</Text>
                      </TouchableOpacity>)}</View>)}
                </>}
              <Text className="font-display text-ink">Transport</Text>
              {(Object.keys(Catalog.TRANSPORT_LABELS) as TransportMode[]).filter(mode => choices.itemType !== 'Fitted carpet' || mode === 'ON_SITE').map(mode =>
                <TouchableOpacity key={mode} accessibilityRole="button" accessibilityState={{selected:choices.transport===mode}}
                  className={`p-3 rounded-xl ${choices.transport===mode ? 'bg-accent' : 'bg-surface-muted'}`}
                  onPress={() => setChoice('transport',mode)}>
                  <Text className={choices.transport===mode ? 'text-white' : 'text-ink'}>{Catalog.TRANSPORT_LABELS[mode]}</Text>
                </TouchableOpacity>)}
            </View> : <ServiceChecklist category={category} serviceId={serviceId} setServiceId={(value) => { setServiceId(value); resetDetails(); }} selections={selections} setGroup={setGroup} toggleGroup={toggleGroup} choices={choices} setChoice={setChoice} />
          )}

          {step === 'DETAILS' && (
            <View>
              <Text className="text-2xl font-display font-black text-ink mb-1">Details & Condition</Text>
              <Text className="font-sans text-sm text-ink/50 font-medium mb-6">
                Add notes and photos of dirty areas so cleaners know what needs cleaning and quote accurately
              </Text>

              <Text className="text-sm font-sans text-ink/60 mb-2">Special instructions (optional)</Text>
              <TouchableOpacity onPress={()=>setSuppliesRequired(value=>!value)} className="flex-row items-center gap-3 p-4 rounded-2xl bg-ink/5 mb-3">
                <View className={`w-5 h-5 rounded border-2 items-center justify-center ${suppliesRequired?'bg-accent border-accent':'border-ink/30'}`}>{suppliesRequired&&<Check size={13} color="#fff" strokeWidth={3} />}</View>
                <View className="flex-1"><Text className="font-sans-bold text-ink">Cleaner should bring supplies</Text></View>
              </TouchableOpacity>
              <Text className="font-sans text-xs text-ink/60 mb-2">These notes are shared with the assigned cleaner after a booking is accepted.</Text>
              <TextInput
                className="font-sans rounded-2xl px-4 py-4 text-sm text-ink bg-ink/5 mb-6"
                placeholder="Gate code, pets, stains to focus on, parking instructions…"
                placeholderTextColor="#9C94C4"
                multiline
                numberOfLines={4}
                value={description}
                onChangeText={setDescription}
                textAlignVertical="top"
              />

              <View className="mb-2">
                <Text className="text-sm font-sans text-ink/60 mb-1">
                  Photos of what needs cleaning (dirty areas & vehicle)
                </Text>
                <Text className="font-sans text-xs text-ink/50 font-medium mb-3">
                  Upload photos of dirty rooms, stains, surfaces, pet hair, or vehicle condition ({photoUris.length}/6)
                </Text>
              </View>

              <View className="flex-row flex-wrap gap-3 mb-4">
                {photoUris.map((url) => (
                  <View key={url} className="w-24 h-24 rounded-2xl overflow-hidden border border-ink/10 relative">
                    <Image source={{ uri: url }} style={{ width: 96, height: 96 }} />
                    <View className="absolute bottom-1 left-1 bg-black/70 px-1.5 py-0.5 rounded-md">
                      <Text className="text-[9px] font-display font-black text-white uppercase">Needs Cleaning</Text>
                    </View>
                    <TouchableOpacity
                      onPress={() => removePhoto(url)}
                      className="absolute top-1 right-1 w-6 h-6 bg-black/70 rounded-full items-center justify-center"
                    >
                      <X size={12} color="#fff" />
                    </TouchableOpacity>
                  </View>
                ))}
              </View>

              {photoUris.length < 6 && (
                <View className="flex-row gap-3">
                  <TouchableOpacity
                    onPress={() => pickPhoto(true)}
                    disabled={isUploadingPhoto}
                    activeOpacity={0.8}
                    className="flex-1 py-3.5 px-4 rounded-2xl border border-dashed border-ink/20 bg-surface flex-row items-center justify-center gap-2"
                  >
                    {isUploadingPhoto ? (
                      <ActivityIndicator color="#3906D2" size="small" />
                    ) : (
                      <>
                        <Camera size={18} color="#3906D2" />
                        <Text className="text-sm font-sans-bold text-accent">Take photo</Text>
                      </>
                    )}
                  </TouchableOpacity>

                  <TouchableOpacity
                    onPress={() => pickPhoto(false)}
                    disabled={isUploadingPhoto}
                    activeOpacity={0.8}
                    className="flex-1 py-3.5 px-4 rounded-2xl border border-dashed border-ink/20 bg-surface flex-row items-center justify-center gap-2"
                  >
                    {isUploadingPhoto ? (
                      <ActivityIndicator color="#3906D2" size="small" />
                    ) : (
                      <>
                        <Sparkles size={18} color="#150256" />
                        <Text className="text-xs font-display font-black text-ink uppercase">Choose from Library</Text>
                      </>
                    )}
                  </TouchableOpacity>
                </View>
              )}
            </View>
          )}

          {step === 'LOCATION' && (
            <View>
              {category==='CAR'&&<>
                <Text className="text-2xl font-display font-black text-ink mb-1">Where should we clean your car?</Text>
                <Text className="font-sans text-sm text-ink/50 font-medium mb-4">Choose a published wash location or have a cleaner come to you.</Text>
                {[{id:'MOBILE' as const,title:'Cleaner comes to you',copy:'The cleaner travels to your address.'},{id:'VISIT_WASH' as const,title:'I’ll visit a car wash',copy:'Choose a car wash with a published location.'}].map(option=><TouchableOpacity key={option.id} onPress={()=>{setCarServiceMode(option.id);setSelectedWashSiteId('');if(option.id==='VISIT_WASH'){setBookingMode('SCHEDULED');setShowWashMap(true);}else setShowWashMap(false);}} className={`p-4 rounded-2xl border-2 mb-2 flex-row items-center ${carServiceMode===option.id?'border-accent bg-white':'border-ink/10 bg-ink/[0.02]'}`}><View className="flex-1"><Text className="font-sans-bold text-ink">{option.title}</Text><Text className="font-sans text-xs text-ink/50 mt-1">{option.copy}</Text></View>{carServiceMode===option.id&&<Check size={18} color="#3906D2"/>}</TouchableOpacity>)}
              </>}
              {category==='CAR'&&carServiceMode==='VISIT_WASH'?<>
                <Text className="text-sm font-display font-black text-ink mt-4 mb-2">Find a wash near</Text>
                <View className="mb-3"><TextInput className="font-sans rounded-2xl px-4 py-4 text-sm text-ink bg-ink/5" placeholder="Enter a town or area to search…" placeholderTextColor="#9C94C4" value={address} onChangeText={editBookingAddress} /></View>
                {addressSuggestions.length>0&&<View className="mb-3 rounded-2xl border border-ink/10 bg-surface">{addressSuggestions.map(item=><TouchableOpacity key={item.id} onPress={() => selectAddressSuggestion(item)} className="px-4 py-3 border-b border-ink/5"><Text className="font-sans text-sm text-ink">{item.label}</Text></TouchableOpacity>)}</View>}
                <TouchableOpacity onPress={useCurrentLocation} disabled={isFetchingLocation} className="flex-row items-center gap-3 bg-accent/10 border border-accent/20 rounded-2xl px-4 py-3 mb-4">{isFetchingLocation?<ActivityIndicator size="small" color="#3906D2"/>:<MapPin size={18} color="#3906D2"/>}<Text className="text-sm font-display font-black text-accent">{isFetchingLocation?'Finding your area…':'Use my current area'}</Text></TouchableOpacity>
                <View className="flex-row items-center justify-between mb-2"><Text className="font-display font-black text-ink">Choose on the map</Text><TouchableOpacity onPress={()=>setShowWashMap(value=>!value)} accessibilityRole="button"><Text className="font-display font-black text-accent">{showWashMap?'Hide map':'Select on map'}</Text></TouchableOpacity></View>
                {showWashMap&&<View className="mb-4 overflow-hidden rounded-3xl border border-ink/10 bg-ink/5" style={{height:420}}>
                  {IS_MAPBOX_AVAILABLE?<Mapbox.MapView style={{flex:1}} styleURL={Mapbox.StyleURL.Street} compassEnabled scaleBarEnabled onDidFinishLoadingMap={()=>recordMapboxUsage('map_view')} onPress={feature=>{const point=feature.geometry?.type==='Point'?feature.geometry.coordinates:undefined;if(!Array.isArray(point)||point.length<2)return;const [lng,lat]=point.map(Number);if(!Number.isFinite(lat)||!Number.isFinite(lng))return;setCoordinates({lat,lng});setSearchProximity({latitude:lat,longitude:lng});setSelectedWashSiteId('');setAddressSuggestions([]);void Location.reverseGeocodeAsync({latitude:lat,longitude:lng}).then(([place])=>{const label=place&&[place.streetNumber,place.street,place.city,place.region].filter(Boolean).join(', ');if(label)setAddress(label);}).catch(()=>{});}}>
                    <Mapbox.Camera centerCoordinate={coordinates?[coordinates.lng,coordinates.lat]:searchProximity?[searchProximity.longitude,searchProximity.latitude]:[31.0522,-17.8292]} zoomLevel={coordinates?12:11}/>
                    {washSites.filter(site=>mapPoint(site)).map(site=><Mapbox.PointAnnotation key={site.id} id={`wash-${site.id}`} coordinate={mapPoint(site)!} title={site.name} snippet={site.address} onSelected={()=>setSelectedWashSiteId(site.id)}><View accessibilityLabel={`Car wash: ${site.name}`} style={{width:selectedWashSiteId===site.id?48:42,height:selectedWashSiteId===site.id?48:42,borderRadius:24,backgroundColor:selectedWashSiteId===site.id?'#3906D2':'#FFFFFF',borderWidth:2,borderColor:'#3906D2',alignItems:'center',justifyContent:'center',elevation:5}}><Car size={20} color={selectedWashSiteId===site.id?'#FFFFFF':'#3906D2'}/></View></Mapbox.PointAnnotation>)}
                    {coordinates&&<Mapbox.PointAnnotation id="wash-search-area" coordinate={[coordinates.lng,coordinates.lat]} title="Search this area"><View style={{width:14,height:14,borderRadius:7,backgroundColor:'#12A66A',borderWidth:2,borderColor:'#FFFFFF'}}/></Mapbox.PointAnnotation>}
                  </Mapbox.MapView>:<View className="flex-1 items-center justify-center p-5"><MapPin size={26} color="#3906D2"/><Text className="font-sans text-sm text-ink/60 text-center mt-2">Map view is unavailable on this device. Choose a wash from the list below.</Text></View>}
                  <View pointerEvents="none" className="absolute top-3 left-3 right-3 rounded-2xl bg-white/95 px-3 py-2"><Text className="font-display font-black text-ink">Tap a car-wash pin to view and select it</Text><Text className="font-sans text-xs text-ink/55 mt-0.5">Tap another area on the map to search nearby.</Text></View>
                </View>}
                {selectedWashSiteId&&washSites.find(site=>site.id===selectedWashSiteId)&&<View className="rounded-2xl border border-accent/25 bg-accent/5 p-4 mb-4"><View className="flex-row items-start gap-3"><View className="w-10 h-10 rounded-xl bg-surface items-center justify-center"><Car size={18} color="#3906D2"/></View><View className="flex-1"><Text className="font-display font-black text-accent">Selected car wash</Text><Text className="font-display font-black text-ink mt-1">{washSites.find(site=>site.id===selectedWashSiteId)?.name}</Text><Text className="font-sans text-sm text-ink/60 mt-1">{washSites.find(site=>site.id===selectedWashSiteId)?.address}</Text></View><Check size={18} color="#3906D2"/></View></View>}
                {selectedWashSiteId&&<View className="mb-4"><Text className="font-display font-black text-ink mb-1">When will you get there?</Text><Text className="font-sans text-xs text-ink/50 mb-2">The car wash will be ready for you at this time.</Text><View className="flex-row gap-2">{[15,30,45,60].map(minutes=><TouchableOpacity key={minutes} accessibilityRole="button" accessibilityState={{selected:washArrivalMinutes===minutes}} testID={`wash-arrival-${minutes}`} onPress={()=>setWashArrivalMinutes(minutes)} className={`flex-1 py-3 rounded-xl items-center border-2 ${washArrivalMinutes===minutes?'bg-accent border-accent':'bg-surface border-ink/10'}`}><Text className={`text-xs font-black ${washArrivalMinutes===minutes?'text-white':'text-ink/60'}`}>{minutes} min</Text></TouchableOpacity>)}</View></View>}
                <Text className="font-display font-black text-ink mb-2">Available car washes {washSites.length>0?`(${washSites.length})`:''}</Text>
                {loadingWashSites?<ActivityIndicator color="#3906D2"/>:washSites.length===0?<Text className="font-sans text-sm text-ink/50 py-3">No published washes found nearby. Search another area or choose a cleaner to come to you.</Text>:washSites.map(site=><TouchableOpacity key={site.id} onPress={()=>{setSelectedWashSiteId(site.id);setShowWashMap(true);}} className={`rounded-2xl border-2 p-4 mb-2 ${selectedWashSiteId===site.id?'border-accent bg-accent/5':'border-ink/10 bg-white'}`}><View className="flex-row items-start gap-3"><View className="w-10 h-10 bg-accent/10 rounded-xl items-center justify-center"><Car size={18} color="#3906D2"/></View><View className="flex-1"><Text className="font-display font-black text-ink">{site.name}</Text><Text className="font-sans text-xs text-ink/55 mt-1">{site.address}</Text></View>{selectedWashSiteId===site.id&&<Check size={18} color="#3906D2"/>}</View></TouchableOpacity>)}
                <Text className="font-sans text-xs text-ink/45 mt-2">The selected wash’s published address becomes the booking destination and is shared with its cleaner.</Text>
              </>:<>
              <Text className="text-2xl font-display font-black text-ink mb-1">Where is the job?</Text>
              <Text className="font-sans text-sm text-ink/50 font-medium mb-6">Enter the address or use your current location</Text>

              <View className="mb-4">
                <Text className="text-xs font-display font-black text-ink/40 uppercase tracking-widest mb-2">Address</Text>
                <View className="border-2 border-ink/10 rounded-2xl bg-ink/[0.02] flex-row items-center gap-3 px-4">
                  <MapPin size={18} color="#9C94C4" />
                  <TextInput
                    className="font-sans flex-1 py-4 text-sm font-medium text-ink"
                    placeholder="Enter an address…"
                    placeholderTextColor="#9C94C4"
                    value={address}
                    onChangeText={value => {
                      if (!coordinates) return editBookingAddress(value);
                      locationSelection.current += 1;
                      setAddress(value);
                    }}
                  />
                </View>
              </View>

              {addressSuggestions.length > 0 && <View className="mb-4 rounded-2xl border border-ink/10 bg-surface">{addressSuggestions.map(item => <TouchableOpacity key={item.id} onPress={() => selectAddressSuggestion(item)} className="px-4 py-3 border-b border-ink/5"><Text className="font-sans text-sm text-ink">{item.label}</Text></TouchableOpacity>)}</View>}
              {coordinates && (
                <View className="mb-3 flex-row items-center justify-between">
                  <Text className="flex-1 font-sans text-xs text-ink/60">
                    {gpsAccuracy !== null && gpsAccuracy > 60
                      ? `GPS accuracy is about ${Math.round(gpsAccuracy)} m. Tap the map to adjust your pin.`
                      : 'Booking pin selected. You can add address details above.'}
                  </Text>
                  <TouchableOpacity accessibilityRole="button" onPress={() => editBookingAddress('')} className="ml-2 p-2">
                    <Text className="font-sans-bold text-xs text-accent">Clear pin</Text>
                  </TouchableOpacity>
                </View>
              )}
              {IS_MAPBOX_AVAILABLE && (
                <View className="mb-4">
                  <TouchableOpacity onPress={() => setShowMapPicker(value => !value)} className="rounded-2xl border border-accent/20 bg-accent/5 px-4 py-4">
                    <Text className="font-display font-black text-accent">{showMapPicker ? 'Hide map' : 'Select on map'}</Text>
                  </TouchableOpacity>
                  {showMapPicker && (
                    <>
                      <View className="mt-2 overflow-hidden rounded-2xl" style={{ height: 240 }}>
                        <Mapbox.MapView
                          style={{ flex: 1 }}
                          styleURL={Mapbox.StyleURL.Street}
                          onDidFinishLoadingMap={() => recordMapboxUsage('map_view')}
                          onPress={feature => {
                            const point = feature.geometry?.type === 'Point' ? feature.geometry.coordinates : undefined;
                            if (point && point.length >= 2) void selectMapLocation(point[0], point[1]);
                          }}
                        >
                          <Mapbox.Camera
                            ref={bookingMapCamera}
                            defaultSettings={{
                              centerCoordinate: coordinates
                                ? [coordinates.lng, coordinates.lat]
                                : searchProximity
                                  ? [searchProximity.longitude, searchProximity.latitude]
                                  : [31.0522, -17.8292],
                              zoomLevel: coordinates || searchProximity ? 17 : 11,
                            }}
                          />
                          {coordinates && (
                            <Mapbox.PointAnnotation id="booking-location" coordinate={[coordinates.lng, coordinates.lat]}>
                              <View style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: '#3906D2', borderWidth: 2, borderColor: 'white' }} />
                            </Mapbox.PointAnnotation>
                          )}
                        </Mapbox.MapView>
                      </View>
                      <Text className="mt-2 font-sans text-xs text-ink/60">Tap the house or entrance to set the exact booking pin.</Text>
                    </>
                  )}
                </View>
              )}
              <TouchableOpacity
                onPress={useCurrentLocation}
                disabled={isFetchingLocation}
                className="flex-row items-center gap-3 bg-accent/10 border border-accent/20 rounded-2xl px-4 py-4"
                activeOpacity={0.8}
              >
                {isFetchingLocation ? <ActivityIndicator size="small" color="#3906D2" /> : <MapPin size={18} color="#3906D2" />}
                <Text className="text-sm font-display font-black text-accent">
                  {isFetchingLocation ? 'Detecting location…' : 'Use my current location'}
                </Text>
              </TouchableOpacity>
              </>}
            </View>
          )}

          {step === 'BUDGET' && (
            <View>
              {bookingMode==='INSTANT'?<>
                <Text className="text-2xl font-display font-black text-ink mb-2">Confirm your price</Text>
                <Text className="font-sans text-sm text-ink/50 mb-5">Book Now uses the listed starting price. A cleaner can accept or decline. If accepted, arrange payment directly with them.</Text>
                <View className="rounded-2xl border border-ink/10 bg-surface p-4 gap-2"><Text className="font-sans text-sm text-ink">{serviceLabel()} starting price: ${Number(Catalog.SERVICE_PACKAGES[category!].find(item=>item.id===serviceId)?.price.replace('$','')??0).toFixed(2)}</Text><Text className="font-display font-black text-lg text-ink">Total: ${(Number(Catalog.SERVICE_PACKAGES[category!].find(item=>item.id===serviceId)?.price.replace('$','')??0)+(suppliesRequired?suppliesFee:0)).toFixed(2)}</Text></View>
              </>:<>
              <Text className="text-2xl font-display font-black text-ink mb-1">Set your budget</Text>
              
              <Text className="font-sans text-sm text-ink/50 font-medium mb-6">
                Choose how you want to price your job. Your request stays open for 30 minutes to receive competitive bids from local pros.
              </Text>

              {/* Option 1: Not sure - check cleaner bids */}
              <TouchableOpacity
                onPress={() => setBudgetOption('NOT_SURE')}
                activeOpacity={0.85}
                className={`p-4 rounded-3xl border-2 mb-3 ${
                  budgetOption === 'NOT_SURE'
                    ? 'border-accent bg-accent/5'
                    : 'border-ink/10 bg-white'
                }`}
              >
                <View className="flex-row items-start gap-3">
                  <View
                    className={`w-10 h-10 rounded-2xl items-center justify-center ${
                      budgetOption === 'NOT_SURE' ? 'bg-accent' : 'bg-ink/5'
                    }`}
                  >
                    <Sparkles size={20} color={budgetOption === 'NOT_SURE' ? '#fff' : '#150256'} />
                  </View>
                  <View className="flex-1">
                    <View className="flex-row items-center gap-2 mb-1">
                      <Text className="text-sm font-display font-black text-ink">
                        Not sure — check cleaner bids
                      </Text>
                      <View className="bg-accent/10 px-2 py-0.5 rounded-full">
                        <Text className="text-[10px] font-display font-black text-accent uppercase">Popular</Text>
                      </View>
                    </View>
                    <Text className="font-sans text-xs text-ink/60 font-medium leading-relaxed">
                      Cleaners will review your checklist and submit their best quotes. You compare prices, ratings, and choose the pro you like.
                    </Text>
                  </View>
                </View>
              </TouchableOpacity>

              {/* Option 2: I have a specific budget */}
              <TouchableOpacity
                onPress={() => setBudgetOption('FIXED')}
                activeOpacity={0.85}
                className={`p-4 rounded-3xl border-2 mb-4 ${
                  budgetOption === 'FIXED'
                    ? 'border-accent bg-accent/5'
                    : 'border-ink/10 bg-white'
                }`}
              >
                <View className="flex-row items-start gap-3">
                  <View
                    className={`w-10 h-10 rounded-2xl items-center justify-center ${
                      budgetOption === 'FIXED' ? 'bg-accent' : 'bg-ink/5'
                    }`}
                  >
                    <DollarSign size={20} color={budgetOption === 'FIXED' ? '#fff' : '#150256'} />
                  </View>
                  <View className="flex-1">
                    <Text className="text-sm font-display font-black text-ink mb-1">
                      I have a specific budget in mind
                    </Text>
                    <Text className="font-sans text-xs text-ink/60 font-medium">
                      Set a target amount you are willing to pay for cleaners to bid around.
                    </Text>
                  </View>
                </View>

                {budgetOption === 'FIXED' && (
                  <View className="mt-4 pt-4 border-t border-ink/5">
                    <Text className="text-xs font-display font-black text-ink/40 uppercase tracking-widest mb-2">
                      Your Target Budget (USD)
                    </Text>
                    <View className="border-2 border-ink/10 rounded-2xl bg-surface px-4 py-3 mb-3">
                      <TextInput
                        className="text-2xl font-display font-black text-ink"
                        placeholder="$0"
                        placeholderTextColor="#9C94C4"
                        keyboardType="decimal-pad"
                        value={budget}
                        onChangeText={setBudget}
                        autoFocus
                      />
                    </View>
                    <View className="flex-row flex-wrap gap-2">
                      {['30', '50', '75', '100', '150'].map((preset) => (
                        <TouchableOpacity
                          key={preset}
                          onPress={() => setBudget(preset)}
                          className={`px-3.5 py-2 rounded-xl border ${
                            budget === preset ? 'border-accent bg-accent/10' : 'border-ink/10 bg-white'
                          }`}
                        >
                          <Text
                            className={`text-xs font-black ${
                              budget === preset ? 'text-accent' : 'text-ink/70'
                            }`}
                          >
                            ${preset}
                          </Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  </View>
                )}
              </TouchableOpacity>
              </>}

              <View className="bg-ink/[0.03] rounded-3xl p-5 border border-ink/10 gap-3">
                <Text className="text-xs font-display font-black text-ink/40 uppercase tracking-widest">Review Request</Text>
                <SummaryRow label="Service" value={serviceLabel()} />
                {specialty ? <SummaryRow label="Transport" value={Catalog.TRANSPORT_LABELS[choices.transport as TransportMode] || 'Choose transport'} /> : <SummaryRow label={category === 'HOUSE' ? 'Property' : 'Vehicle'} value={choices.propertyType || choices.vehicleType || 'Details added in checklist'} />}
                <SummaryRow
                  label="Budget"
                  value={budgetOption === 'NOT_SURE' ? 'Open to cleaner bids' : budget ? `$${budget}` : 'Not set'}
                />
                <SummaryRow label="Location" value={address || 'Not set'} />
                <SummaryRow
                  label="Time"
                  value={
                    timePreference === 'CUSTOM' && customDateTime
                      ? customDateTime.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
                      : Catalog.TIME_OPTIONS.find((t) => t.id === timePreference)?.label ?? ''
                  }
                />
                <SummaryRow
                  label="Condition Photos"
                  value={photoUris.length > 0 ? `${photoUris.length} photos of dirty areas` : 'None'}
                />
              </View>
            </View>
          )}
        </ScrollView>

        <View className="px-5 pb-8 pt-4 border-t border-ink/5 bg-surface">
          <TouchableOpacity
            onPress={step === 'BUDGET' ? handleSubmit : goNext}
            testID="booking-next"
            disabled={!canProceed() || isSubmitting}
            activeOpacity={0.85}
            className={`py-4 rounded-full items-center ${canProceed() ? 'bg-accent' : 'bg-ink/10'}`}
          >
            {isSubmitting ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text className={`font-sans-bold text-base ${canProceed() ? 'text-white' : 'text-ink/30'}`}>
                {step === 'BUDGET' ? bookingConfigStatus === 'loading' ? 'Checking availability…' : 'Submit Request' : 'Next'}
              </Text>
            )}
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

type ChecklistProps = {
  category: ServiceCategory;
  serviceId: string;
  setServiceId: (value: string) => void;
  selections: Record<string, string[]>;
  setGroup: (key: string, value: string[]) => void;
  toggleGroup: (key: string, value: string) => void;
  choices: Record<string, string>;
  setChoice: (key: string, value: string) => void;
};

function ServiceChecklist({ category, serviceId, setServiceId, selections, setGroup, toggleGroup, choices, setChoice }: ChecklistProps) {
  const packages = Catalog.SERVICE_PACKAGES[category] as readonly { id: string; label: string; price: string; description: string }[];
  const isHouse = category === 'HOUSE';
  const service = serviceId;
  const group = (key: string, title: string, options: string[]) => (
    <MultiSelectGroup key={key} title={title} options={options} selected={selections[key] ?? []} onToggle={(value) => toggleGroup(key, value)} onSelectAll={(values) => setGroup(key, values)} />
  );
  const choice = (key: string, title: string, options: string[]) => (
    <ChoiceGroup key={key} title={title} options={options} selected={choices[key] ?? ''} onSelect={(value) => setChoice(key, value)} />
  );
  const conditions = isHouse ? ['Light', 'Normal', 'Heavy'] : ['Light dirt', 'Normal dirt', 'Heavy dirt', 'Very dirty'];
  const propertyBasics = () => <>
    {choice('propertyType', 'Property type', Catalog.PROPERTY_TYPES)}
    {choice('propertySize', 'Property size · approximate total area', Catalog.PROPERTY_SIZES)}
    {choice('bedrooms', 'Bedrooms', Catalog.BEDROOMS)}
    {choice('bathrooms', 'Bathrooms', Catalog.BATHROOMS)}
  </>;
  const vehicleBasics = () => <>
    {choice('vehicleType', 'Vehicle type', Catalog.VEHICLE_TYPES)}
    {choice('vehicleSize', 'Vehicle size', Catalog.VEHICLE_SIZES)}
  </>;

  return <View className="gap-7">
    <View>
      <Text className="text-2xl font-display font-black text-ink mb-1">{isHouse ? 'House Cleaning' : 'Car Cleaning'}</Text>
      <Text className="font-sans text-sm text-ink/50 font-medium mb-4">Choose one service to get started</Text>
      <View className="gap-3">
        {packages.map((item) => <TouchableOpacity key={item.id} onPress={() => setServiceId(item.id)} activeOpacity={0.85} className={`p-4 rounded-2xl border-2 ${serviceId === item.id ? 'border-accent bg-white' : 'border-transparent bg-ink/5'}`}>
          <View className="flex-row items-center justify-between gap-3"><Text className="flex-1 text-base font-sans-bold text-ink">{item.label}</Text><Text className="text-sm font-sans-bold text-accent">Starting from {item.price}</Text></View>
          <Text className="font-sans text-xs text-ink/50 font-medium mt-1">{item.description}</Text>
        </TouchableOpacity>)}
      </View>
    </View>

    {!!service && isHouse && <>
      {service === 'SPECIFIC_ROOM' ? <>
        {group('rooms', 'What do you want cleaned? · Rooms', Catalog.ROOM_OPTIONS)}
        {group('parts', 'Specific parts', Catalog.ROOM_PARTS)}
        {choice('areaSize', 'Area size', Catalog.AREA_SIZES)}
        <View className="gap-5">
          <Text className="text-sm font-display font-black text-ink">What should be done?</Text>
          {Object.entries(Catalog.ROOM_TASKS).filter(([room]) => room === 'Windows' ? (selections.parts ?? []).includes('Windows') : (selections.rooms ?? []).includes(room)).map(([room, tasks]) => group(`roomTasks:${room}`, room, tasks))}
        </View>
      </> : <>
        {group('included', 'What’s included', Catalog.HOUSE_TASKS[service] ?? [])}
        {propertyBasics()}
        {service === 'BASIC_HOUSE' && group('areas', 'Areas to clean', Catalog.HOUSE_AREAS)}
        {service === 'STANDARD_HOUSE' && group('areas', 'Additional areas', Catalog.STANDARD_AREAS)}
        {service === 'BASIC_HOUSE' && group('additions', 'Optional additions', Catalog.BASIC_ADDITIONS)}
        {service === 'STANDARD_HOUSE' && group('additions', 'Optional additions', Catalog.STANDARD_ADDITIONS)}
        {service === 'DEEP_HOUSE' && <View className="gap-5"><Text className="text-sm font-display font-black text-ink">Areas requiring extra attention</Text>{Object.entries(Catalog.DEEP_HOUSE_ATTENTION).map(([area, options]) => group(`attention:${area}`, area, options))}</View>}
        {service !== 'DEEP_HOUSE' && choice('condition', 'Property condition', conditions)}
        {service === 'DEEP_HOUSE' && choice('condition', 'Condition', ['Light', 'Moderate', 'Heavy', 'Very Heavy'])}
      </>}
    </>}

    {!!service && !isHouse && <>
      {service === 'EXTERIOR_WASH' && group('included', 'Included', Catalog.CAR_EXTERIOR_TASKS)}
      {service === 'FULL_CAR' && <>{group('exterior', 'Exterior', Catalog.FULL_CAR_EXTERIOR)}{group('interior', 'Interior', Catalog.FULL_CAR_INTERIOR)}</>}
      {service === 'DEEP_DETAIL' && <>{group('deepInterior', 'Interior deep detail', Catalog.DEEP_CAR_INTERIOR)}{group('deepExterior', 'Exterior deep detail', Catalog.DEEP_CAR_EXTERIOR)}</>}
      {vehicleBasics()}
      {service !== 'EXTERIOR_WASH' && choice('seats', 'Number of seats', Catalog.CAR_SEATS)}
      {service === 'EXTERIOR_WASH' && choice('condition', 'Exterior condition', conditions)}
      {service !== 'EXTERIOR_WASH' && choice('condition', 'Interior condition', service === 'DEEP_DETAIL' ? ['Light', 'Moderate', 'Heavy', 'Severe'] : ['Light', 'Normal', 'Heavy', 'Very dirty'])}
      {service === 'DEEP_DETAIL' && choice('exteriorCondition', 'Exterior condition', ['Light dirt', 'Normal dirt', 'Heavy dirt', 'Severe'])}
      {service === 'EXTERIOR_WASH' && group('additions', 'Optional additions', Catalog.CAR_EXTERIOR_ADDITIONS)}
      {service === 'FULL_CAR' && group('additions', 'Optional additions', Catalog.FULL_CAR_ADDITIONS)}
      {service === 'DEEP_DETAIL' && group('attention', 'Areas requiring extra attention', Catalog.DEEP_CAR_ATTENTION)}
    </>}
  </View>;
}

function MultiSelectGroup({ title, options, selected, onToggle, onSelectAll }: { title: string; options: string[]; selected: string[]; onToggle: (value: string) => void; onSelectAll: (values: string[]) => void }) {
  const allSelected = options.length > 0 && selected.length === options.length;
  const checkbox = (checked: boolean) => <View className={`w-5 h-5 rounded-md border-2 items-center justify-center ${checked ? 'border-accent bg-accent' : 'border-ink/25 bg-white'}`}>{checked && <Check size={12} color="#fff" strokeWidth={3} />}</View>;
  return <View>
    <Text className="text-sm font-sans text-ink/60 mb-2">{title}</Text>
    <View className="rounded-2xl border border-ink/10 overflow-hidden">
      <TouchableOpacity onPress={() => onSelectAll(allSelected ? [] : options)} className="flex-row items-center gap-3 px-4 py-3 bg-ink/5 border-b border-ink/5">{checkbox(allSelected)}<Text className="text-sm font-sans-bold text-accent">Select all</Text></TouchableOpacity>
      {options.map((option, index) => { const checked = selected.includes(option); return <TouchableOpacity key={option} onPress={() => onToggle(option)} className={`flex-row items-center gap-3 px-4 py-3 ${index < options.length - 1 ? 'border-b border-ink/5' : ''}`}>
        {checkbox(checked)}<Text className={`flex-1 text-sm font-medium ${checked ? 'text-ink' : 'text-ink/70'}`}>{option}</Text>
      </TouchableOpacity>; })}
    </View>
  </View>;
}

function ChoiceGroup({ title, options, selected, onSelect }: { title: string; options: string[]; selected: string; onSelect: (value: string) => void }) {
  return <View><Text className="text-sm font-display font-black text-ink mb-2">{title}</Text><Text className="font-sans text-[11px] text-ink/40 font-medium mb-2">Select one</Text><View className="gap-2">
    {options.map((option) => { const checked = selected === option; return <TouchableOpacity key={option} onPress={() => onSelect(option)} className={`flex-row items-center gap-3 px-4 py-3 rounded-2xl border ${checked ? 'border-accent bg-accent/5' : 'border-ink/10 bg-white'}`}>
      <View className={`w-5 h-5 rounded-full border-2 items-center justify-center ${checked ? 'border-accent' : 'border-ink/25'}`}>{checked && <View className="w-2.5 h-2.5 rounded-full bg-accent" />}</View><Text className={`text-sm font-medium ${checked ? 'text-accent' : 'text-ink/70'}`}>{option}</Text>
    </TouchableOpacity>; })}
  </View></View>;
}

function SectionLabel({ n, title, optional }: { n: number; title: string; optional?: boolean }) {
  return (
    <View className="flex-row items-center gap-2 mb-3">
      <View className="w-5 h-5 rounded-full bg-accent items-center justify-center">
        <Text className="text-[10px] font-display font-black text-white">{n}</Text>
      </View>
      <Text className="text-sm font-display font-black text-ink">{title}</Text>
      {optional && <Text className="font-sans text-[10px] font-bold text-ink/30 uppercase">Optional</Text>}
    </View>
  );
}

function ChipGrid({ options, selected, onToggle }: { options: string[]; selected: string[]; onToggle: (v: string) => void }) {
  return (
    <View className="flex-row flex-wrap gap-2">
      {options.map((opt) => (
        <Pill key={opt} label={opt} selected={selected.includes(opt)} onPress={() => onToggle(opt)} />
      ))}
    </View>
  );
}

function Pill({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) {
  return (
    <TouchableOpacity
      onPress={onPress}
      activeOpacity={0.8}
      className={`px-4 py-2.5 rounded-full border-2 ${selected ? 'border-accent bg-accent' : 'border-ink/10 bg-white'}`}
    >
      <Text className={`text-xs font-black ${selected ? 'text-white' : 'text-ink/70'}`}>{label}</Text>
    </TouchableOpacity>
  );
}

function OptionRow({ label, desc, selected, onPress }: { label: string; desc: string; selected: boolean; onPress: () => void }) {
  return (
    <TouchableOpacity
      onPress={onPress}
      activeOpacity={0.8}
      className={`p-4 rounded-2xl border-2 ${selected ? 'border-accent bg-accent/5' : 'border-ink/10 bg-ink/[0.02]'}`}
    >
      <Text className={`text-sm font-black ${selected ? 'text-accent' : 'text-ink'}`}>{label}</Text>
      <Text className="font-sans text-xs text-ink/50 font-medium mt-0.5">{desc}</Text>
    </TouchableOpacity>
  );
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <View className="flex-row justify-between">
      <Text className="font-sans text-xs text-ink/50 font-medium">{label}</Text>
      <Text className="text-xs font-display font-black text-ink flex-1 text-right ml-4" numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}
