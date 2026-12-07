import { appAlert } from '@/components/AppDialog';
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { ArrowLeft, MapPin, Check } from 'lucide-react-native';
import * as Location from 'expo-location';
import { callFunction } from '../services/functions';
import { Mapbox, IS_MAPBOX_AVAILABLE, MAPBOX_ACCESS_TOKEN } from '../services/mapbox';
import { buildAddressSuggestionUrl } from '../services/geocoding';
import { recordMapboxUsage } from '../services/usageMetrics';

type WashSite={id?:string;name:string;address:string;lat:number;lng:number;enabled:boolean};
type Suggestion={id:string;label:string;lat:number;lng:number};
type WashBooking={id:string;serviceType:string;status:string;scheduledDateTime?:string|null;scheduledTime?:string|null;timePreference?:string|null;createdAt:string;assignedToMe:boolean};

export default function CarWashLocationScreen(){
  const [site,setSite]=useState<WashSite>({name:'',address:'',lat:0,lng:0,enabled:true});
  const [suggestions,setSuggestions]=useState<Suggestion[]>([]);
  const [saving,setSaving]=useState(false);
  const [loading,setLoading]=useState(true);
  const [bookings,setBookings]=useState<WashBooking[]>([]);
  const [nextOffset,setNextOffset]=useState<number|null>(null);
  const [bookingLoading,setBookingLoading]=useState(false);
  const [bookingError,setBookingError]=useState('');
  const loadBookings=async(offset=0)=>{setBookingLoading(true);setBookingError('');try{const result=await callFunction<{offset:number},{bookings:WashBooking[];nextOffset:number|null}>('listMyCarWashBookings',{offset});setBookings(current=>offset===0?result.bookings:[...current,...result.bookings]);setNextOffset(result.nextOffset);}catch(error){setBookingError(error instanceof Error?error.message:'Could not load bookings.');}finally{setBookingLoading(false);}};
  useEffect(()=>{void loadBookings();},[]);
  useEffect(()=>{let active=true;callFunction<{}, {site:WashSite|null}>('getMyCarWashSite',{}).then(({site:current})=>{if(active&&current)setSite(current);}).catch(error=>{if(active)appAlert('Wash location unavailable',error instanceof Error?error.message:'Try again.');}).finally(()=>{if(active)setLoading(false);});return()=>{active=false;};},[]);
  useEffect(()=>{if(!MAPBOX_ACCESS_TOKEN||site.address.trim().length<3||site.lat!==0||site.lng!==0){setSuggestions([]);return;}const controller=new AbortController();const timer=setTimeout(()=>{recordMapboxUsage('geocoding');fetch(buildAddressSuggestionUrl(site.address,MAPBOX_ACCESS_TOKEN,null),{signal:controller.signal}).then(response=>response.json()).then(data=>setSuggestions((data.features??[]).filter((item:any)=>Array.isArray(item.center)&&item.center.length>=2).slice(0,5).map((item:any)=>({id:String(item.id),label:String(item.place_name),lng:Number(item.center[0]),lat:Number(item.center[1])})).filter((item:Suggestion)=>Number.isFinite(item.lat)&&Number.isFinite(item.lng)))).catch(()=>setSuggestions([]));},350);return()=>{clearTimeout(timer);controller.abort();};},[site.address,site.lat,site.lng]);
  const save=async()=>{if(site.name.trim().length<2||site.address.trim().length<4||!Number.isFinite(site.lat)||!Number.isFinite(site.lng)||site.lat===0&&site.lng===0){appAlert('Complete the wash details','Enter its business name and address, then choose a map result or place the pin on the map.');return;}setSaving(true);try{await callFunction('saveMyCarWashSite',{name:site.name,address:site.address,lat:site.lat,lng:site.lng,enabled:site.enabled});appAlert('Wash location saved',site.enabled?'Customers can now select this wash when booking car cleaning.':'This wash is hidden from new bookings.');}catch(error){appAlert('Could not save wash location',error instanceof Error?error.message:'Please try again.');}finally{setSaving(false);}};
  const useCurrent=async()=>{try{const permission=await Location.requestForegroundPermissionsAsync();if(!permission.granted){appAlert('Location access needed','Allow location access to place the business pin, or search for its address.');return;}const point=await Location.getCurrentPositionAsync({accuracy:Location.Accuracy.Balanced});setSite(current=>({...current,lat:point.coords.latitude,lng:point.coords.longitude}));}catch{appAlert('Could not read location','Search for the wash address and choose a map result instead.');}};
  return <SafeAreaView className="flex-1 bg-surface"><View className="flex-row items-center gap-3 px-5 pt-4 pb-3"><TouchableOpacity onPress={()=>router.back()} className="w-10 h-10 bg-ink/5 rounded-2xl items-center justify-center"><ArrowLeft size={18} color="#150256"/></TouchableOpacity><View><Text className="font-display text-lg font-black text-ink">Car wash location</Text><Text className="font-sans text-xs text-ink/50">Publish a customer-facing business address</Text></View></View>
    {loading?<View className="flex-1 items-center justify-center"><ActivityIndicator color="#3906D2"/></View>:<ScrollView contentContainerClassName="px-5 pt-3 pb-10" keyboardShouldPersistTaps="handled">
      <View className="bg-violet-50 border border-violet-100 rounded-2xl p-4 mb-5"><Text className="font-display font-black text-violet-950">This address is public</Text><Text className="font-sans text-sm text-violet-900 mt-1">Use your customer-facing wash location, never your home address or live location. Customers who book a visit see this address for directions.</Text></View>
      <Text className="font-display font-black text-ink mb-2">Wash name</Text><TextInput value={site.name} onChangeText={name=>setSite(current=>({...current,name}))} placeholder="e.g. Central Car Wash" className="font-sans rounded-2xl border border-ink/10 px-4 py-4 text-ink mb-4" maxLength={80}/>
      <Text className="font-display font-black text-ink mb-2">Public address</Text><TextInput value={site.address} onChangeText={address=>setSite(current=>({...current,address,lat:0,lng:0}))} placeholder="Search the wash address" className="font-sans rounded-2xl border border-ink/10 px-4 py-4 text-ink" maxLength={240}/>
      {suggestions.length>0&&<View className="border border-ink/10 rounded-2xl mt-2 overflow-hidden">{suggestions.map(item=><TouchableOpacity key={item.id} onPress={()=>{setSite(current=>({...current,address:item.label,lat:item.lat,lng:item.lng}));setSuggestions([]);}} className="px-4 py-3 border-b border-ink/5"><Text className="font-sans text-sm text-ink">{item.label}</Text></TouchableOpacity>)}</View>}
      {IS_MAPBOX_AVAILABLE&&<View className="h-64 rounded-2xl overflow-hidden mt-4"><Mapbox.MapView style={{flex:1}} styleURL={Mapbox.StyleURL.Street} onDidFinishLoadingMap={()=>recordMapboxUsage('map_view')} onPress={feature=>{const point=feature.geometry?.type==='Point'?feature.geometry.coordinates:undefined;if(Array.isArray(point)&&point.length>=2)setSite(current=>({...current,lng:Number(point[0]),lat:Number(point[1])}));}}><Mapbox.Camera defaultSettings={{centerCoordinate:site.lat&&site.lng?[site.lng,site.lat]:[31.0522,-17.8292],zoomLevel:site.lat?15:11}}/>{site.lat!==0&&site.lng!==0&&<Mapbox.PointAnnotation id="wash-location-pin" coordinate={[site.lng,site.lat]}><View className="w-5 h-5 rounded-full bg-accent border-2 border-white"/></Mapbox.PointAnnotation>}</Mapbox.MapView></View>}
      {IS_MAPBOX_AVAILABLE&&<Text className="font-sans text-xs text-ink/50 mt-2">Choose an address suggestion, or tap the map to place the pin precisely.</Text>}
      <TouchableOpacity onPress={useCurrent} className="flex-row items-center gap-2 mt-4 p-3 rounded-xl bg-accent/5"><MapPin size={17} color="#3906D2"/><Text className="font-display font-bold text-accent">Use this device’s current location</Text></TouchableOpacity>
      <TouchableOpacity onPress={()=>setSite(current=>({...current,enabled:!current.enabled}))} className="flex-row items-center gap-3 mt-5 rounded-2xl border border-ink/10 p-4"><View className={`w-6 h-6 rounded-md items-center justify-center ${site.enabled?'bg-accent':'border border-ink/20'}`}>{site.enabled&&<Check size={15} color="white"/>}</View><View className="flex-1"><Text className="font-display font-black text-ink">Show in car wash search</Text><Text className="font-sans text-xs text-ink/50 mt-1">Turn off to hide this wash from new bookings.</Text></View></TouchableOpacity>
      <TouchableOpacity disabled={saving} onPress={()=>void save()} className="rounded-2xl bg-accent p-4 items-center mt-6">{saving?<ActivityIndicator color="white"/>:<Text className="font-display font-black text-white">Save wash location</Text>}</TouchableOpacity>
      <View className="mt-8">
        <Text className="font-display text-lg font-black text-ink">Car wash bookings</Text>
        <Text className="font-sans text-sm text-ink/60 mt-2 mb-4">Prioritize customers who booked ahead and start washing promptly when they arrive. Good service helps earn positive reviews.</Text>
        <TouchableOpacity accessibilityRole="button" disabled={bookingLoading} onPress={()=>void loadBookings()} className="self-start mb-3"><Text className="font-display font-bold text-accent">Refresh bookings</Text></TouchableOpacity>
        {bookingError ? <Text className="font-sans text-sm text-red-700 mb-3">{bookingError}</Text> : null}
        {!bookingLoading&&!bookingError&&bookings.length===0&&<Text className="font-sans text-sm text-ink/50">No pending or active wash bookings.</Text>}
        {bookings.map(booking=><TouchableOpacity key={booking.id} accessibilityRole="button" onPress={()=>router.push(booking.status==='PENDING'?{pathname:'/job/[jobId]',params:{jobId:booking.id}}:{pathname:'/tracking/[jobId]',params:{jobId:booking.id}})} className="rounded-2xl border border-ink/10 p-4 mb-3"><Text className="font-display font-black text-ink">{booking.serviceType||'Car cleaning'}</Text><Text className="font-sans text-sm text-ink/60 mt-1">{booking.status==='PENDING'?'Request awaiting quote':booking.status.replace(/_/g,' ')}</Text><Text className="font-sans text-sm text-ink/60 mt-1">{booking.scheduledDateTime?new Date(booking.scheduledDateTime).toLocaleString():booking.scheduledTime||booking.timePreference||'Time to be agreed'}</Text><Text className="font-sans text-xs text-accent mt-2">View booking</Text></TouchableOpacity>)}
        {bookingLoading&&<ActivityIndicator color="#3906D2"/>}
        {nextOffset!==null&&!bookingLoading&&<TouchableOpacity onPress={()=>void loadBookings(nextOffset)} className="items-center p-3"><Text className="font-display font-bold text-accent">Load more bookings</Text></TouchableOpacity>}
      </View>
    </ScrollView>}</SafeAreaView>;
}
